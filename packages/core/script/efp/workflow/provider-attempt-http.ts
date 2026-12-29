import {
  StartWorkflowProviderAttempt,
  WorkflowRunId,
  type WorkflowFailure,
  type WorkflowProviderAttempt,
} from "@opencode/schema/efp-workflow"
import { Effect, Result, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import { ProviderObservation } from "./provider-observation"
import { ProviderText, type ProviderTextConfig } from "./provider-text"
import { RunService, startFailure } from "./run-service"
import { RoutingService } from "./routing-service"

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeInput = Schema.decodeUnknownEffect(StartWorkflowProviderAttempt, { onExcessProperty: "error" })
const syntheticInput = "Reply with OK. This is a connectivity check."

/** Validates an explicit local request and records the one synthetic provider call it may issue. */
export function providerAttemptHttp(
  request: Request,
  rawId: string,
  webOrigin: string,
  config: ProviderTextConfig | undefined,
): Effect.Effect<Response, WorkflowFailure, RunService | ProviderText | ProviderObservation | RoutingService> {
  if (request.method !== "POST") return Effect.succeed(new Response(null, { status: 405, headers: { Allow: "POST" } }))
  if (!isWorkflowClient(request) || request.headers.get("origin") !== webOrigin) {
    return Effect.fail({ code: "invalid-origin" })
  }
  if (new URL(request.url).searchParams.size || !isJsonRequest(request)) return Effect.fail({ code: "invalid-input" })
  if (!config) return Effect.fail({ code: "provider-unconfigured" })

  return Effect.gen(function* () {
    const runId = yield* decodeRunId(rawId).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
    const body = yield* readJsonBody(request)
    const input = yield* decodeInput(body).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
    const routing = yield* RoutingService
    const catalog = yield* routing.catalog()
    if (catalog.taskBudget || catalog.status === "invalid")
      return yield* Effect.fail({ code: "budget-unavailable" } satisfies WorkflowFailure)
    const runs = yield* RunService
    const provider = yield* ProviderText
    const observations = yield* ProviderObservation
    const reservation = yield* runs
      .reserveProviderAttempt(runId, input.requestId, {
        attemptId: randomUUID(),
        provider: config.provider,
        model: config.model,
        status: "pending",
        startedAt: Date.now(),
        finishedAt: null,
        usage: null,
        failure: null,
      })
      .pipe(Effect.mapError(startFailure))
    if (!reservation.fresh) return Response.json(reservation.attempt, { headers: localHeaders })

    /** Retains the result even when the caller can no longer read the receipt. */
    const complete = (attempt: WorkflowProviderAttempt) =>
      runs.finishProviderAttempt(attempt).pipe(
        Effect.tap(() => observations.record(attempt, runId)),
        Effect.mapError(startFailure),
        Effect.uninterruptible,
      )

    const result = yield* Effect.result(provider.generate(syntheticInput)).pipe(
      Effect.onInterrupt(() =>
        complete({
          ...reservation.attempt,
          status: "unknown",
          finishedAt: Date.now(),
          failure: "provider-unavailable",
        }).pipe(Effect.ignore),
      ),
    )
    const failure = Result.isFailure(result)
      ? result.failure.code === "provider-unconfigured"
        ? "provider-unavailable"
        : result.failure.code
      : null
    const attempt = {
      ...reservation.attempt,
      status:
        failure === null
          ? "succeeded"
          : failure === "provider-timeout" || failure === "provider-unavailable"
            ? "unknown"
            : "failed",
      finishedAt: Date.now(),
      usage: Result.isSuccess(result) ? result.success.usage : null,
      failure,
    } satisfies WorkflowProviderAttempt
    yield* complete(attempt)
    return Response.json(attempt, { headers: localHeaders })
  })
}
