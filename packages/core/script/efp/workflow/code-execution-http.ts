import { Effect, Schema, type Scope } from "effect"
import { WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { CodeHumanReviewInput, type CodeReceipt } from "./code-receipt"
import { runCodeExecution } from "./code-execution"
import { isWorkflowCodeTask } from "./routing-policy"
import { resolveCodeModel } from "./code-provider"
import { isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import type { ProviderTextConfig, ProviderTextConnection, ProviderTextOptions } from "./provider-text"
import { RunService, startFailure } from "./run-service"
import { RunStore } from "./run-store"

const decodeRun = Schema.decodeUnknownEffect(WorkflowRunId)
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
const decodeHumanReview = Schema.decodeUnknownEffect(CodeHumanReviewInput, { onExcessProperty: "error" })
const pending: CodeReceipt = { status: "pending", changedPaths: [] }

/** Authorizes code execution separately from admission to the local Git workflow. */
export function codeExecutionHttp(
  request: Request,
  rawId: string,
  options: {
    readonly webOrigin: string
    readonly repoRoot?: string
    readonly providerConfig?: ProviderTextConfig
    readonly codeProvider?: ProviderTextConnection
    readonly providerOptions?: ProviderTextOptions
    readonly executionScope: Scope.Scope
  },
): Effect.Effect<Response, WorkflowFailure, RunService | RunStore> {
  const start = request.method === "POST"
  if (!start && request.method !== "GET")
    return Effect.succeed(new Response(null, { status: 405, headers: { Allow: "GET, POST" } }))
  if (!isWorkflowClient(request) || (start && request.headers.get("origin") !== options.webOrigin))
    return Effect.fail({ code: "invalid-origin" })
  if (new URL(request.url).searchParams.size || (start && !isJsonRequest(request)))
    return Effect.fail({ code: "invalid-input" })

  const receiptResponse = (receipt: CodeReceipt) => Response.json(receipt, { headers: localHeaders })
  return Effect.gen(function* () {
    const runId = yield* decodeRun(rawId).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
    // Only the exact empty JSON object retains the existing start behavior.
    const body = start ? yield* readJsonBody(request) : {}
    const input = isJsonObject(body) && Object.keys(body).length === 0
      ? undefined
      : yield* decodeHumanReview(body).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))

    const runs = yield* RunService
    const store = yield* RunStore
    const run = yield* runs.get(runId).pipe(Effect.mapError(startFailure))
    if (input) {
      const reviewed = yield* store.code.review(run.repoId, runId, input).pipe(Effect.mapError(startFailure))
      return receiptResponse(reviewed)
    }
    const previous = yield* store.code.get(runId).pipe(Effect.mapError(startFailure))
    if (previous) return receiptResponse(previous)
    if (!isWorkflowCodeTask(run.task))
      return receiptResponse({ ...pending, status: "failed", failure: "unsupported-task" })
    if (!start) return receiptResponse(pending)
    if (run.status !== "accepted") return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
    const repoRoot = options.repoRoot
    if (!repoRoot) return yield* Effect.fail<WorkflowFailure>({ code: "repo-not-available" })

    const model = yield* resolveCodeModel(options.providerConfig, options.codeProvider, options.providerOptions)
    if (!model) return yield* Effect.fail<WorkflowFailure>({ code: "provider-unconfigured" })
    return yield* Effect.gen(function* () {
      const reservation = yield* store.code.begin(run, { providerId: model.provider, modelId: model.model }).pipe(
        Effect.mapError(startFailure),
      )
      if (!reservation.fresh) return receiptResponse(reservation.receipt)

      /** Saves the terminal state even if the initiating browser has closed. */
      const finish = (receipt: CodeReceipt) => store.code.finish(run, model.provider, receipt).pipe(
        Effect.mapError(startFailure), Effect.uninterruptible,
      )
      yield* runCodeExecution(repoRoot, run, reservation.receipt, model,
        (phase) => store.code.progress(run, model.provider, phase), options.providerOptions).pipe(
        Effect.timeoutOrElse({
          duration: "100 seconds",
          orElse: () => Effect.succeed({ ...reservation.receipt, phase: undefined, status: "failed", failure: "execution-timeout" } satisfies CodeReceipt),
        }),
        Effect.onInterrupt(() => finish({
          ...reservation.receipt, phase: undefined, status: "failed", failure: "interrupted",
        }).pipe(Effect.ignore)),
        Effect.flatMap(finish),
        Effect.ignore,
        Effect.interruptible,
        Effect.forkIn(options.executionScope, { startImmediately: true }),
      )
      return receiptResponse(reservation.receipt)
    }).pipe(Effect.uninterruptible)
  })
}
