import {
  EfpSessionTraceEvent,
  EfpWorkflowTraceBinding,
  type EfpSessionTracePage,
  type EfpWorkflowTraceSnapshot,
} from "@opencode/schema/efp-session-trace"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"

const bindingCodec = Schema.fromJsonString(EfpWorkflowTraceBinding)
const eventCodec = Schema.fromJsonString(EfpSessionTraceEvent)
const decodeBinding = Schema.decodeUnknownEffect(bindingCodec)
const decodeEvent = Schema.decodeUnknownEffect(eventCodec)
const encodeBinding = Schema.encodeEffect(bindingCodec)
const encodeEvent = Schema.encodeEffect(eventCodec)

/** Keeps the selected turn and any late completions of processes started during that turn. */
function project(
  binding: EfpWorkflowTraceBinding,
  page: EfpSessionTracePage,
  worktree: { repoId: string; revision: string },
  openProcesses: Set<string>,
) {
  let status = binding.status
  let through = page.through
  const events: EfpSessionTraceEvent[] = []
  for (const event of page.events) {
    if (status === "awaiting-message") {
      if (event.kind === "scope.changed") return undefined
      if (event.kind !== "input" || event.messageId !== binding.messageId) continue
      if (event.worktree?.repoId !== worktree.repoId || event.worktree.revision !== worktree.revision) return undefined
      status = "active"
      events.push(event)
      continue
    }
    if (event.kind === "scope.changed") {
      events.push(event)
      status = "closed"
    } else if (event.kind === "process.succeeded" || event.kind === "process.failed") {
      if (!openProcesses.delete(event.operationId)) continue
      events.push(event)
      if (status === "finishing" && openProcesses.size === 0) status = "closed"
    } else if (status === "active") {
      if (event.kind !== "input") events.push(event)
      if (event.kind === "process.started") openProcesses.add(event.operationId)
      if (event.kind === "input" || event.kind.startsWith("execution.")) {
        status = openProcesses.size ? "finishing" : "closed"
      }
    }
    if (status === "closed") {
      through = event.sequence
      break
    }
  }
  return { binding: { ...binding, through, status }, events }
}

/** Creates an ordered, durable trace per Workflow run without storing upstream payloads. */
export function createDesktopTraceStore(sql: SqlClient.SqlClient) {
  const initialize = sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS efp_desktop_trace_bindings_v1 (
        run_id TEXT PRIMARY KEY NOT NULL REFERENCES efp_runs_v1(run_id), payload TEXT NOT NULL
      )`
      yield* sql`CREATE TABLE IF NOT EXISTS efp_desktop_trace_events_v1 (
        run_id TEXT NOT NULL REFERENCES efp_desktop_trace_bindings_v1(run_id),
        seq INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (run_id, seq)
      )`
    }),
  )

  const binding = Effect.fnUntraced(function* (runId: string) {
    const [row] = yield* sql<{ payload: string }>`
      SELECT payload FROM efp_desktop_trace_bindings_v1 WHERE run_id = ${runId}
    `
    return row ? yield* decodeBinding(row.payload) : null
  })

  const snapshot = Effect.fnUntraced(function* (runId: string) {
    const linked = yield* binding(runId)
    if (!linked) return { binding: null, events: [] } satisfies EfpWorkflowTraceSnapshot
    const recent = yield* sql<{ payload: string }>`
      SELECT payload FROM efp_desktop_trace_events_v1 WHERE run_id = ${runId} ORDER BY seq DESC LIMIT 100
    `
    const events = yield* Effect.forEach([...recent].reverse(), (row) => decodeEvent(row.payload))
    return { binding: linked, events } satisfies EfpWorkflowTraceSnapshot
  })

  /** Atomically applies a single page only if its source cursor is still current. */
  const save = Effect.fnUntraced(function* (
    runId: string,
    expected: EfpWorkflowTraceBinding | null,
    nextBinding: EfpWorkflowTraceBinding,
    page: EfpSessionTracePage,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* binding(runId)
        if (current?.sessionId !== expected?.sessionId || current?.messageId !== expected?.messageId)
          return { conflict: true, snapshot: yield* snapshot(runId) }
        if (current?.status === "closed" || current?.through !== expected?.through)
          return { conflict: false, snapshot: yield* snapshot(runId) }

        const [worktree] = yield* sql<{ repoId: string; revision: string }>`
          SELECT repo_id AS repoId, base_revision AS revision FROM efp_runs_v1 WHERE run_id = ${runId}
        `
        if (!worktree) return yield* Effect.fail(new Error("Missing Workflow run for Desktop trace"))
        const pending = yield* sql<{ operationId: string }>`
          SELECT json_extract(payload, '$.operationId') AS operationId
          FROM efp_desktop_trace_events_v1 WHERE run_id = ${runId}
          AND json_extract(payload, '$.kind') IN ('process.started', 'process.succeeded', 'process.failed')
          GROUP BY operationId
          HAVING SUM(CASE WHEN json_extract(payload, '$.kind') = 'process.started' THEN 1 ELSE -1 END) > 0
        `
        const projected = project(nextBinding, page, worktree, new Set(pending.map((row) => row.operationId)))
        if (!projected) return { conflict: false, scopeMismatch: true, snapshot: yield* snapshot(runId) }
        const payload = yield* encodeBinding(projected.binding)
        yield* sql`
        INSERT INTO efp_desktop_trace_bindings_v1 (run_id, payload) VALUES (${runId}, ${payload})
        ON CONFLICT (run_id) DO UPDATE SET payload = excluded.payload
      `
        for (const event of projected.events) {
          const payload = yield* encodeEvent(event)
          yield* sql`
          INSERT INTO efp_desktop_trace_events_v1 (run_id, seq, payload)
          VALUES (${runId}, ${event.sequence}, ${payload})
          ON CONFLICT (run_id, seq) DO NOTHING
        `
        }
        return { conflict: false, snapshot: yield* snapshot(runId) }
      }),
    )
  })

  return { initialize, snapshot, save }
}
