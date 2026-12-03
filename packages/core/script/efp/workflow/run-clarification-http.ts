import { WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import { isWorkflowClient, localHeaders } from "./http-response"
import { RunService, startFailure } from "./run-service"

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)

/** Returns the local clarification without exposing its contents through the event journal. */
export function runClarificationHttp(
  request: Request,
  rawId: string,
  webOrigin: string,
): Effect.Effect<Response, WorkflowFailure, RunService> {
  if (request.method !== "GET") {
    return Effect.succeed(new Response(null, { status: 405, headers: { ...localHeaders, Allow: "GET" } }))
  }
  const origin = request.headers.get("origin")
  if (!isWorkflowClient(request) || (origin !== null && origin !== webOrigin)) {
    return Effect.fail({ code: "invalid-origin" })
  }
  if (new URL(request.url).searchParams.size) return Effect.fail({ code: "invalid-input" })

  return Effect.gen(function* () {
    const runId = yield* decodeRunId(rawId).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
    const service = yield* RunService
    const clarification = yield* service.clarification(runId).pipe(Effect.mapError(startFailure))
    return Response.json(clarification, { headers: localHeaders })
  })
}
