import { WorkflowResearchReceipt } from "@opencode/schema/efp-routing"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"

const ReceiptJson = Schema.fromJsonString(WorkflowResearchReceipt)
const decodeReceipt = Schema.decodeUnknownEffect(ReceiptJson)
const encodeReceipt = Schema.encodeEffect(ReceiptJson)

/** Closes the active step and leaves unreached work skipped. */
export function interruptResearch(
  receipt: WorkflowResearchReceipt,
  finishedAt: number,
  failure: "interrupted" | "run-stopped",
): WorkflowResearchReceipt {
  return {
    ...receipt,
    status: "interrupted",
    decision: receipt.decision === "running" ? "failed" : receipt.decision,
    researcher: receipt.researcher === "running" ? "failed" : "skipped",
    finishedAt,
    failure,
  }
}

/** Returns the bounded deadline for recovering an abandoned fixture execution. */
export function researchDeadline(receipt: WorkflowResearchReceipt) {
  return (receipt.resumedAt ?? receipt.startedAt) + 30_000
}

/** Stores one durable research receipt per admitted Workflow run. */
export function createResearchStore(sql: SqlClient.SqlClient) {
  const initialize = sql`
    CREATE TABLE IF NOT EXISTS efp_research_runs_v1 (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES efp_runs_v1(run_id),
      json TEXT NOT NULL
    )
  `

  /** Reads the persisted receipt exactly as saved, including an unresolved running attempt. */
  const get = Effect.fnUntraced(function* (runId: string) {
    const [row] = yield* sql<{ readonly json: string }>`
      SELECT json FROM efp_research_runs_v1 WHERE run_id = ${runId}
    `
    if (!row) return undefined

    const receipt = yield* decodeReceipt(row.json)
    if (receipt.runId !== runId) return yield* Effect.fail(new Error("Research receipt does not match its run"))
    return receipt
  })

  /** Atomically claims execution or returns the original receipt without authorizing another caller. */
  const reserve = Effect.fnUntraced(function* (receipt: WorkflowResearchReceipt) {
    if (receipt.status !== "running") return yield* Effect.fail(new Error("Research must start in running status"))
    const payload = yield* encodeReceipt(receipt)

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [inserted] = yield* sql<{ readonly json: string }>`
          INSERT INTO efp_research_runs_v1 (run_id, json)
          VALUES (${receipt.runId}, ${payload})
          ON CONFLICT (run_id) DO NOTHING
          RETURNING json
        `
        if (inserted) return { fresh: true, receipt: yield* decodeReceipt(inserted.json) }

        const winner = yield* get(receipt.runId)
        if (!winner) return yield* Effect.fail(new Error("Research receipt could not be reserved"))
        return { fresh: false, receipt: winner }
      }),
    )
  })

  /** Updates an owned receipt in its expected state and preserves the original plan. */
  const save = Effect.fnUntraced(function* (
    receipt: WorkflowResearchReceipt,
    expected: "running" | "awaiting-input" = "running",
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const stored = yield* get(receipt.runId)
        if (!stored) return yield* Effect.fail(new Error("Research receipt is missing"))
        if (stored.status !== expected) return stored

        const next = {
          ...receipt,
          plan: stored.plan,
          baseRevision: stored.baseRevision,
          startedAt: stored.startedAt,
        }
        const payload = yield* encodeReceipt(next)
        yield* sql`
          UPDATE efp_research_runs_v1 SET json = ${payload}
          WHERE run_id = ${receipt.runId} AND json_extract(json, '$.status') = ${expected}
        `
        return next
      }),
    )
  })

  return { initialize, get, reserve, save }
}
