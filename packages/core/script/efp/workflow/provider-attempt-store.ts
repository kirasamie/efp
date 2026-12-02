import { WorkflowProviderAttempt } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"

const decodeAttempts = Schema.decodeUnknownEffect(Schema.Array(WorkflowProviderAttempt))

/** Builds durable, idempotent provider-attempt operations on the workflow database. */
export function createProviderAttemptStore(sql: SqlClient.SqlClient) {
  const projection = sql`
    attempt_id AS attemptId, provider, model, status, started_at AS startedAt, finished_at AS finishedAt,
    input_tokens AS inputTokens, output_tokens AS outputTokens, total_tokens AS totalTokens, failure
  `

  const initialize = sql`
    CREATE TABLE IF NOT EXISTS efp_provider_attempts_v1 (
      attempt_id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES efp_runs_v1(run_id),
      request_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      total_tokens INTEGER,
      failure TEXT,
      UNIQUE (run_id, request_id)
    )
  `

  const byRequest = (runId: string, requestId: string) =>
    sql<Record<string, unknown>>`
      SELECT ${projection} FROM efp_provider_attempts_v1
      WHERE run_id = ${runId} AND request_id = ${requestId}
    `.pipe(
      Effect.flatMap(decode),
      Effect.map((rows) => rows[0]),
    )

  /** Atomically records the request before a remote call can be issued. */
  const insert = (runId: string, requestId: string, attempt: WorkflowProviderAttempt) =>
    sql`
      INSERT INTO efp_provider_attempts_v1 (attempt_id, run_id, request_id, provider, model, status, started_at)
      VALUES (${attempt.attemptId}, ${runId}, ${requestId}, ${attempt.provider}, ${attempt.model}, 'pending', ${attempt.startedAt})
    `

  /** Checks whether a recent provider request still has an unresolved response. */
  const active = (runId: string, cutoff: number) =>
    sql`
      SELECT 1 FROM efp_provider_attempts_v1
      WHERE run_id = ${runId} AND status = 'pending' AND started_at >= ${cutoff} LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0))

  /** Closes only a pending attempt; a previous receipt remains authoritative. */
  const finish = (attempt: WorkflowProviderAttempt) =>
    sql`
      UPDATE efp_provider_attempts_v1
      SET status = ${attempt.status}, finished_at = ${attempt.finishedAt}, failure = ${attempt.failure},
          input_tokens = ${attempt.usage?.inputTokens ?? null}, output_tokens = ${attempt.usage?.outputTokens ?? null},
          total_tokens = ${attempt.usage?.totalTokens ?? null}
      WHERE attempt_id = ${attempt.attemptId} AND status = 'pending'
    `

  const list = (runId: string) =>
    sql<Record<string, unknown>>`
      SELECT ${projection} FROM efp_provider_attempts_v1
      WHERE run_id = ${runId} ORDER BY started_at, attempt_id
    `.pipe(Effect.flatMap(decode))

  return { initialize, byRequest, insert, finish, list, active }
}

/** Combines nullable usage columns at the SQLite boundary. */
function decode(rows: ReadonlyArray<Record<string, unknown>>) {
  return decodeAttempts(
    rows.map(({ inputTokens, outputTokens, totalTokens, ...row }) => ({
      ...row,
      usage: totalTokens === null ? null : { inputTokens, outputTokens, totalTokens },
    })),
  )
}
