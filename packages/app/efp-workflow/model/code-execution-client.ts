import { WorkflowGithubPrRequest, WorkflowGithubPrSnapshot } from "@opencode/schema/efp-github"
import { WorkflowRun, WorkflowRunId } from "@opencode/schema/efp-workflow"
import { WorkflowCodeBudget } from "@opencode/schema/efp-workflow-budget"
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

/** Measured values are optional. Cached input is a subset of input, never another chargeable total. */
const Usage = Schema.Struct({
  knownTokens: Schema.optionalKey(Schema.NullOr(Schema.Natural)),
  inputTokens: Schema.optionalKey(Schema.Natural),
  cachedTokens: Schema.optionalKey(Schema.Natural),
  outputTokens: Schema.optionalKey(Schema.Natural),
  cost: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  currency: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
  measuredAttempts: Schema.optionalKey(Schema.Natural),
  totalAttempts: Schema.optionalKey(Schema.Natural),
})

export type CodeUsage = typeof Usage.Type

/** The server validates file existence and permissions against the pinned revision. */
const Paths = Schema.Array(Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(240))).check(Schema.isMaxLength(12))

const Batch = Schema.Struct({ edit: Paths, create: Paths }).check(
  Schema.makeFilter(({ edit, create }) => {
    const paths = [...edit, ...create]

    return paths.length <= 12 && new Set(paths.map((path) => path.toLowerCase())).size === paths.length
  }),
)

/** A developer owns exactly one numbered group in the server's decomposition. */
const WorkerIndex = Schema.Natural.check(Schema.isLessThanOrEqualTo(3))

const Subtask = Schema.Struct({
  workerIndex: WorkerIndex,
  goal: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(1542)),
  paths: Paths.check(Schema.isMinLength(1), Schema.isMaxLength(3)),
})

const Subtasks = Schema.Array(Subtask).check(
  Schema.isMinLength(1), Schema.isMaxLength(4),
  Schema.makeFilter((items) => items.every((item, index) => item.workerIndex === index)),
)

/** OpenCode evidence reported by the host, never synthesized from legacy model calls. */
const CodeSession = Schema.Struct({
  ...Usage.fields,
  workerIndex: Schema.optionalKey(WorkerIndex),
  role: Schema.Literals(["decision", "developer", "reviewer"]),
  sessionId: SessionId,
  parentSessionId: Schema.optionalKey(SessionId),
  messageIds: MessageIds,
  stepIds: MessageIds,
}).check(Schema.makeFilter((session) => session.workerIndex === undefined || session.role === "developer"))

export type CodeSession = typeof CodeSession.Type

/** Only explicit per-role overrides leave the client. The server resolves and pins all three roles. */
const ModelId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/))

const RoleModels = Schema.Struct({ decision: ModelId, developer: ModelId, reviewer: ModelId })

const Effort = Schema.Literals(["low", "standard", "high"])

type ModelSelection = Partial<Record<CodeSession["role"], string>>

export type CodeSelection = ModelSelection & {
  effort?: typeof Effort.Type
  replacement?: string
  batch?: typeof Batch.Type
}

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
  ...Usage.fields,
})

/** A linked attempt carries the original scope and one recorded rejection from its parent. */
const Repair = Schema.Struct({
  reason: Schema.Literals(["review", "test", "audit", "ci", "operator"]),
  reusePlan: Schema.optionalKey(Schema.Literal(true)),
  comment: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(720)),
  pullNumber: Schema.optionalKey(Schema.Natural),
  headSha: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
})

export type RepairReason = Exclude<typeof Repair.Type.reason, "ci">

/** Only a persisted inspection is evidence for the accepted tree, independently of its base commit. */
const Publication = Schema.Struct({
  ...WorkflowGithubPrRequest.fields,
  snapshot: WorkflowGithubPrSnapshot,
})

/** Result of the server-side coding workflow, separate from run intake. */
const CodeExecution = Schema.Struct({
  budgetRequired: Schema.optionalKey(Schema.Boolean),
  budget: Schema.optionalKey(WorkflowCodeBudget),
  taskId: Schema.optionalKey(WorkflowRunId),
  attemptId: Schema.optionalKey(WorkflowRunId),
  profile: Schema.optionalKey(Schema.Literals(["opencode-v1", "opencode-v2"])),
  status: Schema.Literals(["pending", "running", "paused", "succeeded", "failed"]),
  pauseRequested: Schema.optionalKey(Schema.Boolean),
  completedSteps: Schema.optionalKey(Schema.Natural.check(Schema.isLessThanOrEqualTo(7))),
  batch: Schema.optionalKey(Batch),
  reviewFeedback: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  repair: Schema.optionalKey(Repair),
  publication: Schema.optionalKey(Publication),
  subtasks: Schema.optionalKey(Subtasks),
  roleProviders: Schema.optionalKey(RoleModels),
  substitutions: Schema.optionalKey(Schema.Array(CodeSession.fields.role).check(Schema.isMaxLength(3))),
  usage: Schema.optionalKey(Usage),
  phaseUsage: Schema.optionalKey(Schema.Struct({
    analysing: Schema.optionalKey(Usage),
    editing: Schema.optionalKey(Usage),
    reviewing: Schema.optionalKey(Usage),
  })),
  retryAllowed: Schema.optionalKey(Schema.Boolean),
  recovery: Schema.optionalKey(Recovery),
  phase: Schema.optionalKey(Schema.Literals(["analysing", "editing", "reviewing", "verifying"])),
  changedPaths: Schema.Array(Schema.String),
  sessions: Schema.optionalKey(Schema.Array(CodeSession).check(
    Schema.isMinLength(1), Schema.isMaxLength(6),
    Schema.makeFilter((items) => new Set(items.map((item) => item.sessionId)).size === items.length),
    Schema.makeFilter((items) => new Set(items.map((item) => [item.role, item.workerIndex].join("/"))).size === items.length),
  )),
  modelId: Schema.optionalKey(Schema.String),
  manualModels: Schema.optionalKey(ManualModels),
  models: Schema.optionalKey(RoleModels),
  effortAvailable: Schema.optionalKey(Schema.Boolean),
  effort: Schema.optionalKey(Effort),
  branch: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  tree: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/))),
  check: Schema.optionalKey(Schema.Literal("passed")),
  review: Schema.optionalKey(Schema.Literal("accepted")),
  diff: Schema.optionalKey(Schema.String),
  humanReview: Schema.optionalKey(HumanReview),
  verification: Schema.optionalKey(CodeVerification),
  previousVerification: Schema.optionalKey(CodeVerification),
  audit: Schema.optionalKey(CodeAudit),
  verificationConfigured: Schema.optionalKey(Schema.Boolean),
  failure: Schema.optionalKey(Schema.String),
}).check(Schema.makeFilter((receipt) =>
  (receipt.completedSteps ?? 0) <= (receipt.subtasks?.length ? receipt.subtasks.length + 3 : receipt.batch ? 7 : 4),
))

export type CodeExecution = typeof CodeExecution.Type

/** Allows preparing a new attempt from a failed or returned coding proposal. */
export function canPrepareRetry(receipt: CodeExecution | undefined) {
  if (receipt?.retryAllowed === false) return false
  return receipt?.humanReview?.decision === "request-changes" ||
    (receipt?.status === "failed" && receipt.failure !== "unsupported-task")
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
    readonly start: (runId: string, models?: CodeSelection, quoteId?: string) => Effect.Effect<CodeExecution, GitStartError>
    /** Obtain a bound quote without granting permission to run a generation. */
    readonly estimate: (runId: string, models?: CodeSelection) => Effect.Effect<CodeExecution, GitStartError>
    /** Prepare a child branch without starting a model request. */
    readonly repair: (parent: WorkflowRun, reason: RepairReason) => Effect.Effect<WorkflowRun, GitStartError>
    /** Start the linked child with the parent's server-pinned choices. */
    readonly startRepair: (runId: string, quoteId?: string) => Effect.Effect<CodeExecution, GitStartError>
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
    /** Repeats failed local checks once, pinned to the original receipt and staged tree. */
    readonly retest: (runId: string, tree: string, startedAt: number) => Effect.Effect<CodeExecution, GitStartError>
    /** Starts the final review only on a separate operator request. */
    readonly audit: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
  }
>()("EFP/CodeExecutionClient") {}

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)

const decodeExecution = Schema.decodeUnknownEffect(CodeExecution)

type CodeAction = HumanReviewInput | { action: "start" | "estimate"; quoteId?: string; models?: ModelSelection; effort?: CodeSelection["effort"]; batch?: CodeSelection["batch"] } |
  { action: "test" | "stop" | "pause" | "resume" | "audit" | "suggest" } | { action: "replace"; model: string } |
  { action: "retest"; tree: string; startedAt: number }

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
  estimate: (runId, { effort, batch, replacement: _, ...models }: CodeSelection = {}) =>
    request(runId, "POST", { action: "estimate", models, effort, batch }),
  start: (runId, { effort, replacement, batch, ...models }: CodeSelection = {}, quoteId) => {
    if (replacement) return request(runId, "POST", { action: "replace", model: replacement })

    if (quoteId || effort || Object.keys(models).length) return request(runId, "POST", { action: "start", models, effort, batch, quoteId })

    return request(runId, "POST", batch ? { action: "start", batch } : undefined)
  },
  repair: Effect.fn("Workflow.prepareRepair")(function* (parent: WorkflowRun, reason: RepairReason) {
    const id = yield* decodeRunId(parent.runId).pipe(Effect.mapError(() => new GitStartError({ code: "run-not-found" })))

    const child = yield* requestWorkflow(
      `/api/efp/runs/${encodeURIComponent(id)}/repair`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason }) },
      Schema.decodeUnknownEffect(WorkflowRun),
    )

    if (child.runId === id || child.retryOf !== id || child.repoId !== parent.repoId || child.task !== parent.task ||
        child.baseRevision !== parent.baseRevision || !child.branch || child.branch === parent.branch)
      return yield* new GitStartError({ code: "invalid-response" })

    return child
  }),
  startRepair: (runId, quoteId) => request(runId, "POST", { action: "start", quoteId }),
  suggest: (runId) => request(runId, "POST", { action: "suggest" }),
  pause: (runId) => request(runId, "POST", { action: "pause" }),
  resume: (runId) => request(runId, "POST", { action: "resume" }),
  stop: (runId) => request(runId, "POST", { action: "stop" }),
  review: (runId, input) => request(runId, "POST", input),
  test: (runId) => request(runId, "POST", { action: "test" }),
  retest: (runId, tree, startedAt) => request(runId, "POST", { action: "retest", tree, startedAt }),
  audit: (runId) => request(runId, "POST", { action: "audit" }),
})
