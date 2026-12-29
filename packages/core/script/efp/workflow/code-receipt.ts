import { Schema } from "effect"
import { WorkflowRunId } from "@opencode/schema/efp-workflow"
import { WorkflowCodeBudget } from "@opencode/schema/efp-workflow-budget"
import { CodeAllocation, type CodeCharge } from "./code-budget"
import { WorkflowGithubPrRequest, WorkflowGithubPrSnapshot } from "@opencode/schema/efp-github"
import { isCodeSourcePath, isNewCodeSourcePath } from "./code-source-path"

/** Identifies the active model step of a running code execution. */
const CodeExecutionPhase = Schema.Literals(["analysing", "editing", "reviewing", "verifying"])
export type CodeExecutionPhase = typeof CodeExecutionPhase.Type

/** Cached tokens are part of input. Cost is a provider measurement in a single currency. */
const Meter = {
  inputTokens: Schema.optionalKey(Schema.Natural),
  cachedTokens: Schema.optionalKey(Schema.Natural),
  outputTokens: Schema.optionalKey(Schema.Natural),
  cost: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  currency: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
}

/** Counts attempted generation requests and reports provider-measured tokens when present. */
const CodeUsageCounters = Schema.Struct({
  ...Meter,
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

/** Identifies one failed check on an unchanged tree, without authorizing another model call. */
export const CodeRetest = Schema.Struct({
  action: Schema.Literal("retest"),
  tree: Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)),
  startedAt: Schema.Int,
})
export type CodeRetest = typeof CodeRetest.Type

/** Stores OpenCode identities and optional measured usage, never prompt or response text. */
const CodeSession = Schema.Struct({
  role: Schema.Literals(["decision", "developer", "reviewer"]),
  workerIndex: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
  knownTokens: Schema.optionalKey(Schema.Natural),
  ...Meter,
  sessionId: Schema.String.check(Schema.isStartingWith("ses_"), Schema.isMaxLength(128)),
  parentSessionId: Schema.optionalKey(Schema.String.check(Schema.isStartingWith("ses_"), Schema.isMaxLength(128))),
  messageIds: Schema.Array(Schema.String.check(Schema.isStartingWith("msg_"), Schema.isMaxLength(128))).check(Schema.isMaxLength(2)),
  stepIds: Schema.Array(Schema.String.check(Schema.isStartingWith("msg_"), Schema.isMaxLength(128))).check(Schema.isMaxLength(2)),
}).check(Schema.makeFilter((session) => session.workerIndex === undefined || session.role === "developer", {
  expected: "workerIndex only on a developer session",
}))
export type CodeSession = typeof CodeSession.Type

/** Only answered, ordered steps can be resumed. Never collapse duplicate identities into a host map. */
export function validCodeSessionPrefix(sessions: readonly CodeSession[], reusePlan = false) {
  if (!sessions.length) return true
  const planner = sessions[0]
  if (planner.role !== "decision" || planner.parentSessionId !== undefined || planner.workerIndex !== undefined ||
      (planner.messageIds.length !== (reusePlan ? 1 : 2) && !(sessions.length === 1 && planner.messageIds.length === 1))) return false
  const ids = sessions.flatMap((session) => [session.sessionId, ...session.messageIds, ...session.stepIds])
  if (new Set(ids).size !== ids.length) return false
  const indexed = sessions[1]?.workerIndex !== undefined
  return sessions.every((session, index) => {
    if (session.stepIds.length !== session.messageIds.length) return false
    if (index === 0) return true
    if (session.parentSessionId !== planner.sessionId || session.messageIds.length !== 1) return false
    if (session.role === "reviewer")
      return index >= 2 && index === sessions.length - 1 && session.workerIndex === undefined
    return session.role === "developer" && (indexed
      ? index <= 4 && session.workerIndex === index - 1
      : index === 1 && session.workerIndex === undefined)
  })
}

/** A repair using the frozen assignments needs only the criteria step, never a second file selection. */
export function completeCodeSessions(sessions?: readonly CodeSession[], workers?: number, reusePlan = false) {
  const count = workers === undefined ? 1 : workers
  return Number.isInteger(count) && count >= 1 && count <= 4 && sessions?.length === count + 2 &&
    sessions[1].workerIndex === (workers === undefined ? undefined : 0) &&
    sessions[count + 1].role === "reviewer" && validCodeSessionPrefix(sessions, reusePlan)
}

const SourcePath = Schema.String.check(Schema.makeFilter(isCodeSourcePath))
const ScopePaths = Schema.Array(SourcePath).check(Schema.isMaxLength(12))

/** Empty lists opt into selection from tracked sources. New paths must always be listed explicitly. */
export const CodeBatch = Schema.Struct({ edit: ScopePaths, create: ScopePaths }).check(
  Schema.makeFilter(({ edit, create }) => {
    const all = [...edit, ...create]
    return all.length <= 12 && create.every(isNewCodeSourcePath) &&
      new Set(all.map((path) => path.toLowerCase())).size === all.length
  }),
)
export type CodeBatch = typeof CodeBatch.Type

/** Numbering is assigned by the server, never taken from an upstream model. */
const CodeSubtask = Schema.Struct({
  workerIndex: Schema.Natural.check(Schema.isLessThanOrEqualTo(3)),
  goal: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(1542)),
  paths: Schema.Array(SourcePath).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
})
export type CodeSubtask = typeof CodeSubtask.Type

/** All declared files must be owned once, and multiple files require independent developers. */
export function validCodeAssignments(batch: CodeBatch, groups: readonly CodeSubtask[], changed?: readonly string[]) {
  const expected = [...batch.edit, ...batch.create]
  const paths = groups.flatMap((group) => group.paths)
  const same = (files: readonly string[]) => files.length === paths.length &&
    new Set(files).size === paths.length && files.every((path) => paths.includes(path))
  return groups.length > 0 && groups.length <= 4 && groups.every((group, i) => group.workerIndex === i) &&
    new Set(paths.map((path) => path.toLowerCase())).size === paths.length &&
    (paths.length === 1 || groups.length > 1) && (!expected.length || same(expected)) && (!changed || same(changed))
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
  ...Meter,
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

/** Rework stays tied to the same task and base. Feedback is bounded, never raw build logs. */
export const CodeRepair = Schema.Struct({
  reason: Schema.Literals(["review", "test", "audit", "ci", "operator"]),
  reusePlan: Schema.optionalKey(Schema.Literal(true)),
  tree: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/))),
  comment: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(720)),
  pullNumber: Schema.optionalKey(Schema.Natural),
  headSha: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
})
export type CodeRepair = typeof CodeRepair.Type

/** Durable result of one authorized code execution on a pinned revision. */
export const CodeReceipt = Schema.Struct({
  status: Schema.Literals(["pending", "running", "paused", "succeeded", "failed"]),
  /** Private SQLite grant. The HTTP boundary only exposes its public budget projection. */
  allocation: Schema.optionalKey(CodeAllocation),
  budget: Schema.optionalKey(WorkflowCodeBudget),
  budgetRequired: Schema.optionalKey(Schema.Boolean),
  taskId: Schema.optionalKey(WorkflowRunId),
  attemptId: Schema.optionalKey(WorkflowRunId),
  profile: Schema.optionalKey(Schema.Literals(["opencode-v1", "opencode-v2"])),
  models: Schema.optionalKey(CodeModels),
  roleProviders: Schema.optionalKey(CodeModels),
  substitutions: Schema.optionalKey(Schema.Array(CodeSession.fields.role).check(Schema.isMaxLength(3))),
  batch: Schema.optionalKey(CodeBatch),
  subtasks: Schema.optionalKey(Schema.Array(CodeSubtask).check(Schema.isMinLength(1), Schema.isMaxLength(4))),
  effort: Schema.optionalKey(CodeEffort),
  manual: Schema.optionalKey(ModelSelection),
  connectionId: Schema.optionalKey(Schema.String),
  responseFormat: Schema.optionalKey(Schema.Literals(["json_schema", "json_object"])),
  pauseRequested: Schema.optionalKey(Schema.Boolean),
  completedSteps: Schema.optionalKey(Schema.Int),
  audit: Schema.optionalKey(Audit),
  repair: Schema.optionalKey(CodeRepair),
  reviewFeedback: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  criteria: Schema.optionalKey(Schema.Array(Schema.String)),
  sessions: Schema.optionalKey(Schema.Array(CodeSession).check(Schema.isMinLength(1), Schema.isMaxLength(6))),
  retryAllowed: Schema.optionalKey(Schema.Boolean),
  phase: Schema.optionalKey(CodeExecutionPhase),
  changedPaths: Schema.Array(Schema.String),
  modelId: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  tree: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/))),
  publication: Schema.optionalKey(Schema.Struct({
    ...WorkflowGithubPrRequest.fields,
    snapshot: WorkflowGithubPrSnapshot,
  })),
  check: Schema.optionalKey(Schema.Literal("passed")),
  review: Schema.optionalKey(Schema.Literal("accepted")),
  diff: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxCodeReviewDiffBytes))),
  humanReview: Schema.optionalKey(CodeHumanReview),
  verification: Schema.optionalKey(CodeVerification),
  previousVerification: Schema.optionalKey(CodeVerification),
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

/** Automatic rework is one explicitly requested Standard attempt on a closed set of paths. */
export function canRepairCode(item: CodeReceipt, reason: CodeRepair["reason"]) {
  if (!item.batch || !(item.batch.edit.length + item.batch.create.length) || item.effort !== "standard" ||
      item.repair || !item.attemptId || item.taskId !== item.attemptId || !item.models || !item.connectionId ||
      item.retryAllowed === false || (reason !== "ci" && reason !== "operator" && item.humanReview)) return false
  if (reason === "review") return item.status === "failed" && item.failure === "review-rejected" && !!item.reviewFeedback
  if (item.status !== "succeeded" || item.review !== "accepted" || !item.diff || !item.tree) return false
  if (reason === "operator") return item.humanReview?.decision === "request-changes" &&
    !!item.humanReview.comment?.trim() && item.humanReview.comment.length <= 720
  if (reason === "test") return item.verification?.failure === "test-failed" &&
    item.verification.commands.some((cmd) => cmd.status === "failed" && cmd.exitCode != null && cmd.exitCode !== 0)
  if (item.verification?.status !== "passed") return false
  if (reason === "audit") return item.audit?.status === "rejected" && !!item.audit.comment
  return item.audit?.status === "accepted" && item.humanReview?.decision === "accept"
}
export type CodeModelPhase = Exclude<CodeExecutionPhase, "verifying">
export type CodeProgress = Pick<CodeReceipt, "phase" | "usage" | "phaseUsage" | "review" | "sessions" | "criteria" | "subtasks"> &
  { readonly charge?: CodeCharge }

/** Never exposed in HTTP receipts. Only bounded replies and the digest of each corresponding prompt. */
export const CodeCheckpoint = Schema.Struct({
  answers: Schema.Array(Schema.Struct({ digest: Schema.String, text: Schema.String.check(Schema.isMaxLength(96000)) }))
    .check(Schema.isMaxLength(7)),
  worktree: Schema.optionalKey(Schema.String),
  inFlight: Schema.Boolean,
})
export type CodeCheckpoint = typeof CodeCheckpoint.Type
export type CodeRoute = Required<Pick<CodeReceipt, "models" | "connectionId">> &
  Pick<CodeReceipt, "manual" | "responseFormat" | "effort" | "batch" | "roleProviders" | "substitutions"> & { providerId: string; modelId: string }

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
  const staleAfter = receipt.batch ? 600_000 : 360_000
  if (receipt.status === "running" && receipt.startedAt !== undefined && now - receipt.startedAt > staleAfter) {
    return { ...receipt, phase: undefined, status: "failed", failure: "interrupted", retryAllowed: false }
  }
  return receipt
}
