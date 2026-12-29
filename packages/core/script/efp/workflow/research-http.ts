import { WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { WorkflowResearchStart } from "@opencode/schema/efp-routing"
import type { ResearchRoles } from "./research-roles"
import type { ProviderObservation } from "./provider-observation"
import { RoutingService } from "./routing-service"
import { Effect, Schema } from "effect"
import { isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import { runResearch, type ResearchExecutionConfig } from "./research-execution"
import { RunService, startFailure } from "./run-service"
import { RunStore } from "./run-store"

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeInput = Schema.decodeUnknownEffect(WorkflowResearchStart, { onExcessProperty: "error" })
const invalidInput = { code: "invalid-input" } as const

/** Reads a scoped receipt or accepts execution confirmed against the current service configuration. */
export function researchHttp(
  request: Request,
  rawId: string,
  webOrigin: string,
  config: ResearchExecutionConfig | undefined,
): Effect.Effect<
  Response,
  WorkflowFailure,
  RunStore | RunService | ResearchRoles | RoutingService | ProviderObservation
> {
  if (request.method !== "GET" && request.method !== "POST")
    return Effect.succeed(new Response(null, { status: 405, headers: { ...localHeaders, Allow: "GET, POST" } }))
  const origin = request.headers.get("origin")
  if (!isWorkflowClient(request) || ((request.method === "POST" || origin !== null) && origin !== webOrigin))
    return Effect.fail({ code: "invalid-origin" } satisfies WorkflowFailure)
  if (new URL(request.url).searchParams.size || (request.method === "POST" && !isJsonRequest(request)))
    return Effect.fail(invalidInput)

  const advertised = {
    enabled: config !== undefined,
    mode: config?.mode,
    connectionId: config?.mode === "live" ? config.confirmationId : undefined,
  }
  return Effect.gen(function* () {
    const runId = yield* decodeRunId(rawId).pipe(Effect.mapError(() => invalidInput))
    const runs = yield* RunService
    const run = yield* runs.get(runId).pipe(Effect.mapError(startFailure))
    if (request.method === "GET") {
      const store = yield* RunStore
      const saved = yield* store.research.get(runId).pipe(Effect.mapError(startFailure))
      return Response.json({ ...advertised, receipt: saved ?? null }, { headers: localHeaders })
    }

    if (!config) return yield* Effect.fail({ code: "provider-unconfigured" } satisfies WorkflowFailure)
    const body = yield* readJsonBody(request)
    const input = yield* decodeInput(body).pipe(Effect.mapError(() => invalidInput))
    const routing = yield* RoutingService
    const catalog = yield* routing.catalog()
    if (config.mode === "live" && (catalog.taskBudget || catalog.status === "invalid"))
      return yield* Effect.fail({ code: "budget-unavailable" } satisfies WorkflowFailure)
    if (
      (config.mode === "live" && (input.mode !== "live" || input.connectionId !== config.confirmationId)) ||
      (config.mode === "fixture" && (input.mode === "live" || input.connectionId !== undefined))
    )
      return yield* Effect.fail({ code: "request-conflict" } satisfies WorkflowFailure)
    const receipt = yield* runResearch(run, input.selection, config).pipe(Effect.mapError(startFailure))
    return Response.json({ ...advertised, receipt }, { headers: localHeaders })
  })
}
