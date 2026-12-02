import { WorkflowRunEvent, type WorkflowRun } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"

const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(WorkflowRunEvent))

/** Builds SQL operations for the append-only journal on the run store's connection. */
export function createRunEventStore(sql: SqlClient.SqlClient) {
  const projection = sql`
    events.run_id AS runId, events.seq AS sequence, events.event_type AS type, events.revision,
    events.occurred_at AS occurredAt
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
    JOIN efp_runs_v1 AS runs ON runs.run_id = events.run_id
    WHERE runs.repo_id = ${repoId} AND events.run_id = ${runId} AND events.seq > ${after}
    ORDER BY events.seq ASC LIMIT ${limit + 1}
  `.pipe(Effect.flatMap(decodeEvents))

  /** Retrieves the committed event for a command retry within a verified run. */
  const byCommand = (runId: string, requestId: string) =>
    sql`
    SELECT ${projection} FROM efp_run_events_v1 AS events
    WHERE run_id = ${runId} AND command_id = ${requestId}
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
  const append = (event: WorkflowRunEvent, requestId: string) => sql`
    INSERT INTO efp_run_events_v1 (run_id, seq, event_type, revision, occurred_at, command_id)
    VALUES (${event.runId}, ${event.sequence}, ${event.type}, ${event.revision}, ${event.occurredAt}, ${requestId})
  `

  return { initialize, initial, list, latest, append, byCommand }
}
