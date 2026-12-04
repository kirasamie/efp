import { WorkflowAgentStepEvent, WorkflowRunEvent, type WorkflowRun } from "@opencode/schema/efp-workflow"
import { EfpSessionTraceEvent } from "@opencode/schema/efp-session-trace"
import { Clock, Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"

const AgentJson = Schema.fromJsonString(WorkflowAgentStepEvent)
const DesktopJson = Schema.fromJsonString(EfpSessionTraceEvent)
const encodeAgent = Schema.encodeEffect(AgentJson)
const decodeWireEvents = Schema.decodeUnknownEffect(Schema.Array(WorkflowRunEvent))
const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ ...WorkflowRunEvent.fields, agent: Schema.NullOr(AgentJson), desktop: Schema.NullOr(DesktopJson) }),
  ),
)

/** Converts old journal rows with no associated role payload to the existing wire format. */
const decodeEvents = (rows: readonly Record<string, unknown>[]) =>
  decodeRows(rows).pipe(
    Effect.flatMap((events) =>
      decodeWireEvents(
        events.map(({ agent, desktop, ...event }) => ({
          ...event,
          ...(agent === null ? {} : { agent }),
          ...(desktop === null ? {} : { desktop }),
        })),
      ),
    ),
  )

/** Builds SQL operations for the append-only journal on the run store's connection. */
export function createRunEventStore(sql: SqlClient.SqlClient) {
  const projection = sql`
    events.run_id AS runId, events.seq AS sequence, events.event_type AS type, events.revision,
    events.occurred_at AS occurredAt, role_event.payload AS agent, native_event.payload AS desktop
  `

  // The initial event is recoverable for existing rows using their original Git pin and time.
  const initialize = sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
      CREATE TABLE IF NOT EXISTS efp_run_events_v1 (
        run_id TEXT NOT NULL REFERENCES efp_runs_v1(run_id),
        seq INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        revision TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        command_id TEXT,
        PRIMARY KEY (run_id, seq),
        UNIQUE (run_id, command_id)
      )
    `
      yield* sql`
        CREATE TABLE IF NOT EXISTS efp_run_agent_events_v1 (
          run_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY (run_id, seq),
          FOREIGN KEY (run_id, seq) REFERENCES efp_run_events_v1(run_id, seq)
        )
      `

      yield* sql`
        CREATE TABLE IF NOT EXISTS efp_run_desktop_events_v1 (
          run_id TEXT NOT NULL, seq INTEGER NOT NULL, native_seq INTEGER NOT NULL,
          PRIMARY KEY (run_id, seq),
          UNIQUE (run_id, native_seq),
          FOREIGN KEY (run_id, seq) REFERENCES efp_run_events_v1(run_id, seq),
          FOREIGN KEY (run_id, native_seq) REFERENCES efp_desktop_trace_events_v1(run_id, seq)
        )
      `
      yield* sql`
      INSERT INTO efp_run_events_v1 (run_id, seq, event_type, revision, occurred_at)
      SELECT run_id, 1, 'run.accepted', base_revision, created_at
      FROM efp_runs_v1
      WHERE NOT EXISTS (
        SELECT 1 FROM efp_run_events_v1 WHERE run_id = efp_runs_v1.run_id AND seq = 1
      )
      ON CONFLICT (run_id, seq) DO NOTHING
    `
    }),
  )

  /** Records the winning admission without adding a second event on a repeated command. */
  const initial = (run: WorkflowRun) => sql`
    INSERT INTO efp_run_events_v1 (run_id, seq, event_type, revision, occurred_at)
    VALUES (${run.runId}, 1, 'run.accepted', ${run.baseRevision}, ${run.createdAt})
    ON CONFLICT (run_id, seq) DO NOTHING
  `

  /** Fetches the next ascending journal window scoped to the authorized worktree. */
  const list = (repoId: string, runId: string, after: number, limit: number) =>
    sql`
    SELECT ${projection} FROM efp_run_events_v1 AS events
    LEFT JOIN efp_run_agent_events_v1 AS role_event ON role_event.run_id = events.run_id AND role_event.seq = events.seq
    LEFT JOIN efp_run_desktop_events_v1 AS imported ON imported.run_id = events.run_id AND imported.seq = events.seq
    LEFT JOIN efp_desktop_trace_events_v1 AS native_event ON native_event.run_id = imported.run_id AND native_event.seq = imported.native_seq
    JOIN efp_runs_v1 AS runs ON runs.run_id = events.run_id
    WHERE runs.repo_id = ${repoId} AND events.run_id = ${runId} AND events.seq > ${after}
    ORDER BY events.seq ASC LIMIT ${limit + 1}
  `.pipe(Effect.flatMap(decodeEvents))

  /** Retrieves the committed event for a command retry within a verified run. */
  const byCommand = (runId: string, requestId: string) =>
    sql`
    SELECT ${projection} FROM efp_run_events_v1 AS events
    LEFT JOIN efp_run_agent_events_v1 AS role_event ON role_event.run_id = events.run_id AND role_event.seq = events.seq
    LEFT JOIN efp_run_desktop_events_v1 AS imported ON imported.run_id = events.run_id AND imported.seq = events.seq
    LEFT JOIN efp_desktop_trace_events_v1 AS native_event ON native_event.run_id = imported.run_id AND native_event.seq = imported.native_seq
    WHERE events.run_id = ${runId} AND events.command_id = ${requestId}
  `.pipe(
      Effect.flatMap(decodeEvents),
      Effect.map((rows) => rows[0]),
    )

  /** Retrieves the last position in the verified run for an optimistic write. */
  const latest = (runId: string) =>
    sql<{ sequence: number }>`
    SELECT seq AS sequence FROM efp_run_events_v1 WHERE run_id = ${runId} ORDER BY seq DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0]?.sequence ?? 0))

  /** Appends the receipt in the same transaction that changes the run status. */
  const append = (event: WorkflowRunEvent, requestId: string | null) => sql`
    INSERT INTO efp_run_events_v1 (run_id, seq, event_type, revision, occurred_at, command_id)
    VALUES (${event.runId}, ${event.sequence}, ${event.type}, ${event.revision}, ${event.occurredAt}, ${requestId})
  `

  /** Writes an agent event alongside its safe payload within the caller’s transaction. */
  const appendAgent = Effect.fnUntraced(function* (
    event: Omit<WorkflowRunEvent, "type" | "agent">,
    agent: WorkflowAgentStepEvent,
  ) {
    const payload = yield* encodeAgent(agent)
    yield* append({ ...event, type: "agent.step.changed" }, null)
    yield* sql`INSERT INTO efp_run_agent_events_v1 (run_id, seq, payload) VALUES (${event.runId}, ${event.sequence}, ${payload})`
  })

  /** Adds journal references for saved native events without duplicating their payload. */
  const syncDesktop = Effect.fnUntraced(function* (runId: string, limit = -1) {
    const unmapped = yield* sql<{ nativeSequence: number; revision: WorkflowRun["baseRevision"] }>`
      SELECT native.seq AS nativeSequence, runs.base_revision AS revision
      FROM efp_desktop_trace_events_v1 AS native
      JOIN efp_runs_v1 AS runs ON runs.run_id = native.run_id
      WHERE native.run_id = ${runId} AND NOT EXISTS (
        SELECT 1 FROM efp_run_desktop_events_v1 AS recorded
        WHERE recorded.run_id = native.run_id AND recorded.native_seq = native.seq
      )
      ORDER BY native.seq LIMIT ${limit}
    `
    if (unmapped.length === 0) return
    let sequence = yield* latest(runId)
    const occurredAt = yield* Clock.currentTimeMillis
    for (const event of unmapped) {
      sequence++
      yield* append({ runId, sequence, type: "desktop.trace.recorded", revision: event.revision, occurredAt }, null)
      yield* sql`
        INSERT INTO efp_run_desktop_events_v1 (run_id, seq, native_seq)
        VALUES (${runId}, ${sequence}, ${event.nativeSequence})
      `
    }
  })

  return { initialize, initial, list, latest, append, appendAgent, byCommand, syncDesktop }
}
