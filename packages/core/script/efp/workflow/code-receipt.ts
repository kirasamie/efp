import { Schema } from "effect"

/** Identifies the active model step of a running code execution. */
const CodeExecutionPhase = Schema.Literals(["analysing", "editing", "reviewing", "verifying"])
export type CodeExecutionPhase = typeof CodeExecutionPhase.Type

/** Counts attempted generation requests and reports provider-measured tokens when present. */
const CodeUsageCounters = Schema.Struct({
  knownTokens: Schema.NullOr(Schema.Int),
  measuredAttempts: Schema.Int,
  totalAttempts: Schema.Int,
})
export type CodeUsageCounters = typeof CodeUsageCounters.Type

/** Maximum UTF-8 bytes retained for a complete staged diff preview. */
export const maxCodeReviewDiffBytes = 48 * 1024

const ReviewComment = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(2000))

/** The operator can optionally comment on approval and must explain requested changes. */
export const CodeHumanReviewInput = Schema.Union([
  Schema.Struct({ decision: Schema.Literal("accept"), comment: Schema.optionalKey(ReviewComment) }),
  Schema.Struct({ decision: Schema.Literal("request-changes"), comment: ReviewComment }),
])
export type CodeHumanReviewInput = typeof CodeHumanReviewInput.Type

/** Records a human verdict on the retained diff without authorizing any Git action. */
const CodeHumanReview = Schema.Struct({
  decision: Schema.Literals(["accept", "request-changes"]),
  comment: Schema.optionalKey(ReviewComment),
  decidedAt: Schema.Int,
})

/** Durable result of one authorized code execution on a pinned revision. */
export const CodeReceipt = Schema.Struct({
  status: Schema.Literals(["pending", "running", "succeeded", "failed"]),
  retryAllowed: Schema.optionalKey(Schema.Boolean),
  phase: Schema.optionalKey(CodeExecutionPhase),
  changedPaths: Schema.Array(Schema.String),
  modelId: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  check: Schema.optionalKey(Schema.Literal("passed")),
  review: Schema.optionalKey(Schema.Literal("accepted")),
  diff: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxCodeReviewDiffBytes))),
  humanReview: Schema.optionalKey(CodeHumanReview),
  failure: Schema.optionalKey(Schema.String),
  startedAt: Schema.optionalKey(Schema.Int),
  usage: Schema.optionalKey(CodeUsageCounters),
  phaseUsage: Schema.optionalKey(Schema.Struct({
    analysing: Schema.optionalKey(CodeUsageCounters),
    editing: Schema.optionalKey(CodeUsageCounters),
    reviewing: Schema.optionalKey(CodeUsageCounters),
  })),
})
export type CodeReceipt = typeof CodeReceipt.Type
export type CodeModelPhase = Exclude<CodeExecutionPhase, "verifying">
export type CodeProgress = Pick<CodeReceipt, "phase" | "usage" | "phaseUsage" | "review">

/** Reports interrupted receipts after all permitted calls could have completed. */
export function observeCodeReceipt(receipt: CodeReceipt, now: number): CodeReceipt {
  if (receipt.status === "running" && receipt.startedAt !== undefined && now - receipt.startedAt > 150_000) {
    return { ...receipt, phase: undefined, status: "failed", failure: "interrupted", retryAllowed: false }
  }
  return receipt
}
