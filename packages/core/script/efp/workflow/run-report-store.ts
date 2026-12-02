import {
  WorkflowEventSequence,
  WorkflowRun,
  WorkflowRunId,
  WorkflowRunStatus,
  type WorkflowRunReport,
} from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"

const ReportRow = Schema.Struct({
  runId: WorkflowRunId,
  baseRevision: WorkflowRun.fields.baseRevision,
  status: WorkflowRunStatus,
  asOfSequence: WorkflowEventSequence,
  revision: WorkflowRun.fields.baseRevision,
  occurredAt: Schema.Int,
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(ReportRow))

/** Builds the run report from one SQLite snapshot for the configured worktree. */
export function readRunReport(sql: SqlClient.SqlClient, repoId: string, runId: string) {
  return sql`
    SELECT runs.run_id AS runId, runs.base_revision AS baseRevision, runs.status,
      (
        SELECT MAX(event.seq) FROM efp_run_events_v1 AS event WHERE event.run_id = runs.run_id
      ) AS asOfSequence,
      admission.revision,
      admission.occurred_at AS occurredAt
    FROM efp_runs_v1 AS runs
    LEFT JOIN efp_run_events_v1 AS admission
      ON admission.run_id = runs.run_id AND admission.seq = 1 AND admission.event_type = 'run.accepted'
    WHERE runs.repo_id = ${repoId} AND runs.run_id = ${runId}
  `.pipe(
    Effect.flatMap(decodeRows),
    Effect.map((rows): WorkflowRunReport | undefined => {
      const row = rows[0]
      if (!row) return

      return {
        runId: row.runId,
        baseRevision: row.baseRevision,
        status: row.status,
        asOfSequence: row.asOfSequence,
        admission: {
          runId: row.runId,
          sequence: 1,
          type: "run.accepted",
          revision: row.revision,
          occurredAt: row.occurredAt,
        },
        outcome: "unverified",
        roles: [],
        criteria: [],
        usage: { knownTokens: null, measuredAttempts: 0, totalAttempts: 0 },
        providerAttempts: [],
      }
    }),
  )
}
