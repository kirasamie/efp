import { WorkflowRunClarification, WorkflowRunStatus } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"

type Checkpoint = NonNullable<WorkflowRunClarification["checkpoint"]>

const decodeCheckpoint = Schema.decodeUnknownEffect(WorkflowRunClarification.fields.checkpoint)
const decodeReceipt = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ fingerprint: Schema.String, status: WorkflowRunStatus })),
)

/** Provides checkpoint data and command receipts through the run store's SQLite connection. */
export function createRunClarificationStore(sql: SqlClient.SqlClient) {
  const initialize = sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE IF NOT EXISTS efp_run_clarifications_v1 (
          run_id TEXT PRIMARY KEY NOT NULL REFERENCES efp_runs_v1(run_id),
          checkpoint_id TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          reason TEXT NOT NULL,
          question TEXT NOT NULL,
          requested_at INTEGER NOT NULL,
          requested_sequence INTEGER NOT NULL,
          answer_text TEXT,
          answered_at INTEGER,
          answer_sequence INTEGER,
          CHECK ((answer_text IS NULL AND answered_at IS NULL AND answer_sequence IS NULL)
              OR (answer_text IS NOT NULL AND answered_at IS NOT NULL AND answer_sequence IS NOT NULL))
        )
      `
      yield* sql`
        CREATE TABLE IF NOT EXISTS efp_run_command_receipts_v1 (
          run_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          fingerprint TEXT NOT NULL,
          status_after TEXT NOT NULL,
          PRIMARY KEY (run_id, seq),
          FOREIGN KEY (run_id, seq) REFERENCES efp_run_events_v1(run_id, seq)
        )
      `
    }),
  )

  /** Loads a checkpoint only after the caller has verified the run's repository. */
  const read = Effect.fnUntraced(function* (runId: string) {
    const [row] = yield* sql<Record<string, unknown>>`
      SELECT checkpoint_id AS checkpointId, schema_version AS schemaVersion, reason, question,
             requested_at AS requestedAt, requested_sequence AS requestedSequence,
             answer_text AS answerText, answered_at AS answeredAt, answer_sequence AS answerSequence
      FROM efp_run_clarifications_v1 WHERE run_id = ${runId}
    `
    if (!row) return null

    const { answerText, answeredAt, answerSequence, ...checkpoint } = row
    const unanswered = answerText === null && answeredAt === null && answerSequence === null
    return yield* decodeCheckpoint({
      ...checkpoint,
      answer: unanswered ? null : { text: answerText, answeredAt, sequence: answerSequence },
    })
  })

  /** Inserts the single checkpoint allowed for a run in the command transaction. */
  const request = (runId: string, checkpoint: Checkpoint) => sql`
    INSERT INTO efp_run_clarifications_v1 (
      run_id, checkpoint_id, schema_version, reason, question, requested_at, requested_sequence
    )
    VALUES (${runId}, ${checkpoint.checkpointId}, ${checkpoint.schemaVersion}, ${checkpoint.reason},
            ${checkpoint.question}, ${checkpoint.requestedAt}, ${checkpoint.requestedSequence})
  `

  /** Stores an answer only for the open checkpoint validated by the same transaction. */
  const answer = (runId: string, checkpointId: string, value: NonNullable<Checkpoint["answer"]>) => sql`
    UPDATE efp_run_clarifications_v1
    SET answer_text = ${value.text}, answered_at = ${value.answeredAt}, answer_sequence = ${value.sequence}
    WHERE run_id = ${runId} AND checkpoint_id = ${checkpointId} AND answer_text IS NULL
  `

  /** Loads the original command outcome without copying the user answer into the receipt. */
  const readReceipt = (runId: string, sequence: number) =>
    sql`
      SELECT fingerprint, status_after AS status
      FROM efp_run_command_receipts_v1 WHERE run_id = ${runId} AND seq = ${sequence}
    `.pipe(
      Effect.flatMap(decodeReceipt),
      Effect.map((rows) => rows[0]),
    )

  /** Pins the payload fingerprint and resulting status to its committed journal event. */
  const appendReceipt = (runId: string, sequence: number, fingerprint: string, status: WorkflowRunStatus) => sql`
    INSERT INTO efp_run_command_receipts_v1 (run_id, seq, fingerprint, status_after)
    VALUES (${runId}, ${sequence}, ${fingerprint}, ${status})
  `

  return { initialize, read, request, answer, readReceipt, appendReceipt }
}
