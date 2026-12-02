import { WorkflowRoutingPreview } from "@opencode/schema/efp-routing"
import { Effect, Schema } from "effect"
import { failureResponse, isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import { RoutingService } from "./routing-service"

const decodePreview = Schema.decodeUnknownEffect(WorkflowRoutingPreview, { onExcessProperty: "error" })

/** Serves catalog reads and local previews with the workflow client's normal access checks. */
export function routingHttp(request: Request, endpoint: "catalog" | "preview", webOrigin: string) {
  const method = endpoint === "catalog" ? "GET" : "POST"
  if (request.method !== method) {
    return Effect.succeed(new Response(null, { status: 405, headers: { ...localHeaders, Allow: method } }))
  }

  const origin = request.headers.get("origin")
  if (!isWorkflowClient(request) || ((endpoint === "preview" || origin !== null) && origin !== webOrigin)) {
    return Effect.succeed(failureResponse({ code: "invalid-origin" }))
  }

  if (new URL(request.url).searchParams.size || (endpoint === "preview" && !isJsonRequest(request))) {
    return Effect.succeed(failureResponse({ code: "invalid-input" }))
  }

  return Effect.gen(function* () {
    const routing = yield* RoutingService
    if (endpoint === "catalog") {
      const catalog = yield* routing.catalog()
      return Response.json(catalog, { headers: localHeaders })
    }

    const body = yield* readJsonBody(request)
    const preview = yield* decodePreview(body).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
    const decision = yield* routing.preview(preview)
    return Response.json(decision, { headers: localHeaders })
  }).pipe(Effect.catch((failure) => Effect.succeed(failureResponse(failure))))
}
