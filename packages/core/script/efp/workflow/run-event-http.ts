import { WorkflowRunCommand, WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import { isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import { RunService, startFailure } from "./run-service"

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeCommand = Schema.decodeUnknownEffect(WorkflowRunCommand, { onExcessProperty: "error" })
const decodePage = Schema.decodeUnknownEffect(
  Schema.Struct({
    after: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    limit: Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
  }),
)
const invalidInput = () => ({ code: "invalid-input" }) as const
const invalidOrigin = () => ({ code: "invalid-origin" }) as const

/** Validates the journal boundary and delegates ordered reads and explicit local commands. */
export function runEventHttp(
  request: Request,
  rawId: string,
  readsEvents: boolean,
  webOrigin: string,
): Effect.Effect<Response, WorkflowFailure, RunService> {
  const method = readsEvents ? "GET" : "POST"
  if (request.method !== method) {
    return Effect.succeed(new Response(null, { status: 405, headers: { Allow: method } }))
  }
  if (!isWorkflowClient(request)) return Effect.fail(invalidOrigin())
  if (!readsEvents && request.headers.get("origin") !== webOrigin) return Effect.fail(invalidOrigin())

  return Effect.gen(function* () {
    const runId = yield* decodeRunId(rawId).pipe(Effect.mapError(invalidInput))
    const params = new URL(request.url).searchParams
    const service = yield* RunService

    if (readsEvents) {
      if ([...params.keys()].some((key) => (key !== "limit" && key !== "after") || params.getAll(key).length !== 1)) {
        return yield* Effect.fail(invalidInput())
      }
      const page = yield* decodePage({
        after: params.get("after") ?? "0",
        limit: params.get("limit") ?? "20",
      }).pipe(Effect.mapError(invalidInput))
      const result = yield* service.events(runId, page.after, page.limit).pipe(Effect.mapError(startFailure))
      return Response.json(result, { headers: localHeaders })
    }

    if (params.size || !isJsonRequest(request)) return yield* Effect.fail(invalidInput())
    const body = yield* readJsonBody(request)
    const input = yield* decodeCommand(body).pipe(Effect.mapError(invalidInput))
    const receipt = yield* service.command(runId, input).pipe(Effect.mapError(startFailure))
    return Response.json(receipt, { headers: localHeaders })
  })
}
