import { WorkflowRunId } from "@opencode/schema/efp-workflow"
import { Context, Effect, Layer, Schema } from "effect"
import { GitStartError, requestWorkflow } from "./git-start-client"

/** Records a human decision about the persisted proposal. */
const HumanReviewInput = Schema.Struct({
  decision: Schema.Literals(["accept", "request-changes"]),
  comment: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
})
export type HumanReviewInput = typeof HumanReviewInput.Type
const HumanReview = Schema.Struct({ ...HumanReviewInput.fields, decidedAt: Schema.Int })

/** Reports deterministic commands executed against the saved proposal. */
const CodeVerification = Schema.Struct({
  status: Schema.Literals(["pending", "running", "passed", "failed"]),
  startedAt: Schema.optionalKey(Schema.Number),
  finishedAt: Schema.optionalKey(Schema.Number),
  failure: Schema.optionalKey(Schema.String),
  commands: Schema.Array(Schema.Struct({
    label: Schema.String,
    status: Schema.Literals(["pending", "running", "passed", "failed"]),
    exitCode: Schema.optionalKey(Schema.Number),
    output: Schema.optionalKey(Schema.String),
  })),
})

/** Bounds identifiers and the number of admitted messages and model steps retained per role. */
const SessionId = Schema.String.check(Schema.isStartingWith("ses_"), Schema.isMaxLength(128))
const MessageId = Schema.String.check(Schema.isStartingWith("msg_"), Schema.isMaxLength(128))
const MessageIds = Schema.Array(MessageId).check(Schema.isMaxLength(2))

/** OpenCode evidence reported by the host, never synthesized from legacy model calls. */
const CodeSession = Schema.Struct({
  role: Schema.Literals(["decision", "developer", "reviewer"]),
  sessionId: SessionId,
  parentSessionId: Schema.optionalKey(SessionId),
  messageIds: MessageIds,
  stepIds: MessageIds,
})
export type CodeSession = typeof CodeSession.Type

/** Only explicit per-role overrides leave the client. The server resolves and pins all three roles. */
const ModelId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/))
const RoleModels = Schema.Struct({ decision: ModelId, developer: ModelId, reviewer: ModelId })
const Effort = Schema.Literals(["low", "standard", "high"])
export type CodeSelection = Partial<Record<CodeSession["role"], string>> & { effort?: typeof Effort.Type; replacement?: string }

/** A server-derived alternative for one failed role in a separately admitted retry. */
const Recovery = Schema.Struct({
  role: Schema.Literals(["decision", "developer", "reviewer"]),
  previous: ModelId,
  model: Schema.optionalKey(ModelId),
  unavailable: Schema.optionalKey(Schema.Boolean),
})

/** Limits the picker to the bounded list from the workflow server. */
const ManualModels = Schema.Array(Schema.Struct({
  id: ModelId, label: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
})).check(Schema.isMaxLength(32))

/** Evidence of the separately authorized review of the tested patch. */
const CodeAudit = Schema.Struct({
  status: Schema.Literals(["running", "accepted", "rejected", "failed"]),
  failure: Schema.optionalKey(Schema.String),
  comment: Schema.optionalKey(Schema.String),
  sessionId: Schema.optionalKey(SessionId),
  messageId: Schema.optionalKey(MessageId),
  stepId: Schema.optionalKey(MessageId),
  knownTokens: Schema.optionalKey(Schema.NullOr(Schema.Natural)),
})

/** Result of the server-side coding workflow, separate from run intake. */
const CodeExecution = Schema.Struct({
  taskId: Schema.optionalKey(WorkflowRunId),
  attemptId: Schema.optionalKey(WorkflowRunId),
  profile: Schema.optionalKey(Schema.Literals(["opencode-v1", "opencode-v2"])),
  status: Schema.Literals(["pending", "running", "paused", "succeeded", "failed"]),
  pauseRequested: Schema.optionalKey(Schema.Boolean),
  completedSteps: Schema.optionalKey(Schema.Natural.check(Schema.isLessThanOrEqualTo(4))),
  retryAllowed: Schema.optionalKey(Schema.Boolean),
  recovery: Schema.optionalKey(Recovery),
  phase: Schema.optionalKey(Schema.Literals(["analysing", "editing", "reviewing", "verifying"])),
  changedPaths: Schema.Array(Schema.String),
  sessions: Schema.optionalKey(Schema.Array(CodeSession).check(Schema.isMinLength(1), Schema.isMaxLength(3))),
  modelId: Schema.optionalKey(Schema.String),
  manualModels: Schema.optionalKey(ManualModels),
  models: Schema.optionalKey(RoleModels),
  effortAvailable: Schema.optionalKey(Schema.Boolean),
  effort: Schema.optionalKey(Effort),
  branch: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  check: Schema.optionalKey(Schema.Literal("passed")),
  review: Schema.optionalKey(Schema.Literal("accepted")),
  diff: Schema.optionalKey(Schema.String),
  humanReview: Schema.optionalKey(HumanReview),
  verification: Schema.optionalKey(CodeVerification),
  audit: Schema.optionalKey(CodeAudit),
  verificationConfigured: Schema.optionalKey(Schema.Boolean),
  failure: Schema.optionalKey(Schema.String),
})

export type CodeExecution = typeof CodeExecution.Type

/** Allows preparing a new attempt from a failed or returned coding proposal. */
export function canPrepareRetry(receipt: CodeExecution | undefined) {
  return receipt?.humanReview?.decision === "request-changes" ||
    (receipt?.status === "failed" && receipt.failure !== "unsupported-task" && receipt.retryAllowed !== false)
}

/** Keeps the actionable answer first on retry. Never truncate the answer or overwrite the user's draft. */
export function retryTask(task: string, answer?: string, comment?: string) {
  const request = answer || task
  const context = answer ? "\n\nИсходное задание\n" + task : ""
  const review = comment ? "\n\nКомментарий к правке\n" + comment : ""
  return [request + context + review, request + context, request + review].find((text) => text.length <= 8000) ?? request
}

/** Separates reading a run receipt from explicitly starting its coding workflow. */
export class CodeExecutionClient extends Context.Service<
  CodeExecutionClient,
  {
    readonly read: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
    /** Latches explicit choices at start. Missing roles keep the server's automatic selection. */
    readonly start: (runId: string, models?: CodeSelection) => Effect.Effect<CodeExecution, GitStartError>
    /** Reads the provider catalog without creating an attempt. */
    readonly suggest: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
    /** Requests a checkpoint after the active model step. */
    readonly pause: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
    /** Continues a paused attempt with its existing model assignments. */
    readonly resume: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
    /** Interrupts the current code attempt without stopping the parent run or a verification. */
    readonly stop: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
    readonly review: (runId: string, input: HumanReviewInput) => Effect.Effect<CodeExecution, GitStartError>
    readonly test: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
    /** Starts the final review only on a separate operator request. */
    readonly audit: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
  }
>()("EFP/CodeExecutionClient") {}

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeExecution = Schema.decodeUnknownEffect(CodeExecution)

type CodeAction = HumanReviewInput | { action: "start"; models: CodeSelection; effort?: CodeSelection["effort"] } |
  { action: "test" | "stop" | "pause" | "resume" | "audit" | "suggest" } | { action: "replace"; model: string }

/** Validates the run identifier before addressing the local HTTP endpoint. */
function request(runId: string, method: "GET" | "POST", input?: CodeAction) {
  return decodeRunId(runId).pipe(
    Effect.mapError(() => new GitStartError({ code: "run-not-found" })),
    Effect.flatMap((id) =>
      requestWorkflow(
        `/api/efp/runs/${encodeURIComponent(id)}/code-execution`,
        method === "GET" ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(input ?? {}) },
        decodeExecution,
      ),
    ),
  )
}

/** Supplies the same-origin Workflow transport. */
export const codeExecutionHttpLayer = Layer.succeed(CodeExecutionClient, {
  read: (runId) => request(runId, "GET"),
  start: (runId, { effort, replacement, ...models }: CodeSelection = {}) => request(runId, "POST",
    replacement ? { action: "replace", model: replacement }
      : effort || Object.keys(models).length ? { action: "start", models, effort } : undefined),
  suggest: (runId) => request(runId, "POST", { action: "suggest" }),
  pause: (runId) => request(runId, "POST", { action: "pause" }),
  resume: (runId) => request(runId, "POST", { action: "resume" }),
  stop: (runId) => request(runId, "POST", { action: "stop" }),
  review: (runId, input) => request(runId, "POST", input),
  test: (runId) => request(runId, "POST", { action: "test" }),
  audit: (runId) => request(runId, "POST", { action: "audit" }),
})
