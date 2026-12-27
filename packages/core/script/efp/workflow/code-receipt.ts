import { Schema } from "effect"
import { WorkflowRunId } from "@opencode/schema/efp-workflow"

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

/** Bounds retained UTF-8 output per test command. */
export const maxCodeVerificationOutputBytes = 8 * 1024

/** Provides one deadline for worktree verification and all operator commands. */
export const maxCodeVerificationMillis = 120_000

/** Safe status, timing, outcome and bounded output of an individual check. */
const CodeVerificationCommandResult = Schema.Struct({
  label: Schema.String,
  status: Schema.Literals(["pending", "running", "passed", "failed"]),
  startedAt: Schema.optionalKey(Schema.Int),
  finishedAt: Schema.optionalKey(Schema.Int),
  exitCode: Schema.optionalKey(Schema.Int),
  output: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(maxCodeVerificationOutputBytes + 1))),
})

/** Durable evidence of the operator's test request for one exact staged diff. */
const CodeVerification = Schema.Struct({
  status: Schema.Literals(["pending", "running", "passed", "failed"]),
  startedAt: Schema.optionalKey(Schema.Int),
  finishedAt: Schema.optionalKey(Schema.Int),
  failure: Schema.optionalKey(Schema.Literals(["test-failed", "interrupted", "worktree-mismatch", "test-timeout", "test-unavailable"])),
  commands: Schema.Array(CodeVerificationCommandResult).check(Schema.isMaxLength(4)),
})
export type CodeVerification = typeof CodeVerification.Type

/** Stores actual OpenCode identifiers without retaining prompts or replies in the journal. */
const CodeSession = Schema.Struct({
  role: Schema.Literals(["decision", "developer", "reviewer"]),
  sessionId: Schema.String.check(Schema.isStartingWith("ses_"), Schema.isMaxLength(128)),
  parentSessionId: Schema.optionalKey(Schema.String.check(Schema.isStartingWith("ses_"), Schema.isMaxLength(128))),
  messageIds: Schema.Array(Schema.String.check(Schema.isStartingWith("msg_"), Schema.isMaxLength(128))).check(Schema.isMaxLength(2)),
  stepIds: Schema.Array(Schema.String.check(Schema.isStartingWith("msg_"), Schema.isMaxLength(128))).check(Schema.isMaxLength(2)),
})
export type CodeSession = typeof CodeSession.Type

/** Require two planner replies and distinct, independently recorded child steps. */
export function completeCodeSessions(sessions?: readonly CodeSession[]) {
  if (sessions?.length !== 3 || new Set(sessions.map((session) => session.sessionId)).size !== 3) return false
  const [planner, developer, reviewer] = sessions
  if (planner.role !== "decision" || planner.parentSessionId !== undefined ||
      developer.role !== "developer" || reviewer.role !== "reviewer" ||
      developer.parentSessionId !== planner.sessionId || reviewer.parentSessionId !== planner.sessionId) return false
  const ids = sessions.flatMap((session) => [...session.messageIds, ...session.stepIds])
  return new Set(ids).size === 8 && sessions.every((session) =>
    session.messageIds.length === (session.role === "decision" ? 2 : 1) &&
    session.stepIds.length === session.messageIds.length)
}

const ModelId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/))
export const CodeModels = Schema.Struct({ decision: ModelId, developer: ModelId, reviewer: ModelId })
export type CodeModels = typeof CodeModels.Type
export const ModelSelection = Schema.Struct({
  decision: Schema.optionalKey(ModelId), developer: Schema.optionalKey(ModelId), reviewer: Schema.optionalKey(ModelId),
})
export type ModelSelection = typeof ModelSelection.Type
export const CodeEffort = Schema.Literals(["low", "standard", "high"])
export type CodeEffort = typeof CodeEffort.Type
export const ManualModels = Schema.Array(Schema.Struct({
  id: ModelId, label: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
})).check(Schema.isMaxLength(32))
export type ManualModels = typeof ManualModels.Type

const Audit = Schema.Struct({
  status: Schema.Literals(["running", "accepted", "rejected", "failed"]),
  startedAt: Schema.Int,
  failure: Schema.optionalKey(Schema.String),
  comment: Schema.optionalKey(Schema.String),
  sessionId: Schema.optionalKey(Schema.String),
  messageId: Schema.optionalKey(Schema.String),
  stepId: Schema.optionalKey(Schema.String),
  knownTokens: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  attempted: Schema.optionalKey(Schema.Boolean),
})
export type CodeAudit = typeof Audit.Type

/** Durable result of one authorized code execution on a pinned revision. */
export const CodeReceipt = Schema.Struct({
  status: Schema.Literals(["pending", "running", "paused", "succeeded", "failed"]),
  taskId: Schema.optionalKey(WorkflowRunId),
  attemptId: Schema.optionalKey(WorkflowRunId),
  profile: Schema.optionalKey(Schema.Literals(["opencode-v1", "opencode-v2"])),
  models: Schema.optionalKey(CodeModels),
  effort: Schema.optionalKey(CodeEffort),
  manual: Schema.optionalKey(ModelSelection),
  connectionId: Schema.optionalKey(Schema.String),
  responseFormat: Schema.optionalKey(Schema.Literals(["json_schema", "json_object"])),
  pauseRequested: Schema.optionalKey(Schema.Boolean),
  completedSteps: Schema.optionalKey(Schema.Int),
  audit: Schema.optionalKey(Audit),
  criteria: Schema.optionalKey(Schema.Array(Schema.String)),
  sessions: Schema.optionalKey(Schema.Array(CodeSession).check(Schema.isMinLength(1), Schema.isMaxLength(3))),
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
  verification: Schema.optionalKey(CodeVerification),
  verificationConfigured: Schema.optionalKey(Schema.Boolean),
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
export type CodeProgress = Pick<CodeReceipt, "phase" | "usage" | "phaseUsage" | "review" | "sessions" | "criteria">

/** Never exposed in HTTP receipts. Only bounded replies and the digest of each corresponding prompt. */
export const CodeCheckpoint = Schema.Struct({
  answers: Schema.Array(Schema.Struct({ digest: Schema.String, text: Schema.String.check(Schema.isMaxLength(96000)) }))
    .check(Schema.isMaxLength(4)),
  worktree: Schema.optionalKey(Schema.String),
  inFlight: Schema.Boolean,
})
export type CodeCheckpoint = typeof CodeCheckpoint.Type
export type CodeRoute = Required<Pick<CodeReceipt, "models" | "connectionId">> &
  Pick<CodeReceipt, "manual" | "responseFormat" | "effort"> & { providerId: string; modelId: string }

/** Converts outstanding test evidence to a terminal interrupted snapshot. */
export function interruptedCodeVerification(verification: CodeVerification, now: number): CodeVerification {
  return {
    ...verification,
    status: "failed",
    failure: "interrupted",
    finishedAt: now,
    commands: verification.commands.map((command) =>
      command.status === "running" ? { ...command, status: "failed", finishedAt: now } : command,
    ),
  }
}

/** Reports interrupted receipts after all permitted calls could have completed. */
export function observeCodeReceipt(receipt: CodeReceipt, now: number): CodeReceipt {
  if (receipt.audit?.status === "running" && now - receipt.audit.startedAt > 90_000)
    return { ...receipt, audit: { ...receipt.audit, status: "failed", failure: "interrupted" } }
  if (receipt.status === "running" && receipt.startedAt !== undefined && now - receipt.startedAt > 150_000) {
    return { ...receipt, phase: undefined, status: "failed", failure: "interrupted", retryAllowed: false }
  }
  return receipt
}
