import { Schema } from "effect"

/** Durable result of one authorized code execution on a pinned revision. */
export const CodeReceipt = Schema.Struct({
  status: Schema.Literals(["pending", "running", "succeeded", "failed"]),
  changedPaths: Schema.Array(Schema.String),
  modelId: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  check: Schema.optionalKey(Schema.Literal("passed")),
  failure: Schema.optionalKey(Schema.String),
  startedAt: Schema.optionalKey(Schema.Int),
  usage: Schema.optionalKey(Schema.Struct({
    knownTokens: Schema.NullOr(Schema.Int),
    measuredAttempts: Schema.Int,
    totalAttempts: Schema.Int,
  })),
})
export type CodeReceipt = typeof CodeReceipt.Type

/** Reports interrupted receipts after all permitted calls could have completed. */
export function observeCodeReceipt(receipt: CodeReceipt, now: number): CodeReceipt {
  if (receipt.status === "running" && receipt.startedAt !== undefined && now - receipt.startedAt > 150_000) {
    return { ...receipt, status: "failed", failure: "interrupted" }
  }
  return receipt
}
