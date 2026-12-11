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

/** Result of the server-side coding workflow, separate from run intake. */
const CodeExecution = Schema.Struct({
  status: Schema.Literals(["pending", "running", "succeeded", "failed"]),
  retryAllowed: Schema.optionalKey(Schema.Boolean),
  phase: Schema.optionalKey(Schema.Literals(["analysing", "editing", "reviewing", "verifying"])),
  changedPaths: Schema.Array(Schema.String),
  modelId: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  check: Schema.optionalKey(Schema.Literal("passed")),
  review: Schema.optionalKey(Schema.Literal("accepted")),
  diff: Schema.optionalKey(Schema.String),
  humanReview: Schema.optionalKey(HumanReview),
  failure: Schema.optionalKey(Schema.String),
})

export type CodeExecution = typeof CodeExecution.Type

/** Allows preparing a new attempt from a failed or returned coding proposal. */
export function canPrepareRetry(receipt: CodeExecution | undefined) {
  return receipt?.humanReview?.decision === "request-changes" ||
    (receipt?.status === "failed" && receipt.failure !== "unsupported-task" && receipt.retryAllowed !== false)
}

/** Separates reading a run receipt from explicitly starting its coding workflow. */
export class CodeExecutionClient extends Context.Service<
  CodeExecutionClient,
  {
    readonly read: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
    readonly start: (runId: string) => Effect.Effect<CodeExecution, GitStartError>
    readonly review: (runId: string, input: HumanReviewInput) => Effect.Effect<CodeExecution, GitStartError>
  }
>()("EFP/CodeExecutionClient") {}

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeExecution = Schema.decodeUnknownEffect(CodeExecution)

/** Validates the run identifier before addressing the local HTTP endpoint. */
function request(runId: string, method: "GET" | "POST", input?: HumanReviewInput) {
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
  start: (runId) => request(runId, "POST"),
  review: (runId, input) => request(runId, "POST", input),
})
