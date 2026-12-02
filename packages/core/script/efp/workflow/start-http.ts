import { StartWorkflow, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import { gitWorkspaceLayer } from "./git-workspace"
import { RunService, runServiceLayer, startFailure } from "./run-service"

const decodeStart = Schema.decodeUnknownEffect(StartWorkflow, { onExcessProperty: "error" })

const failureStatus: Record<WorkflowFailure["code"], number> = {
  "invalid-input": 400,
  "invalid-origin": 403,
  "repo-not-available": 404,
  "head-unborn": 409,
  "git-unavailable": 503,
  "git-timeout": 504,
  "git-failed": 503,
  "revision-changed": 409,
  "request-conflict": 409,
  "service-unavailable": 503,
}

/** Builds the local workflow HTTP routes over a single shared run service. */
export function startWorkflowRoutes(options: { readonly repoRoot?: string; readonly webOrigin: string }) {
  const runtime = ManagedRuntime.make(runServiceLayer.pipe(Layer.provide(gitWorkspaceLayer(options.repoRoot))))
  const json = (body: WorkflowFailure) => Response.json(body, { status: failureStatus[body.code] })

  async function handle(request: Request, path: string): Promise<Response | undefined> {
    if (path !== "/api/efp/repository" && path !== "/api/efp/runs") return

    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(request.headers.get("host") ?? "")) {
      return json({ code: "invalid-origin" })
    }

    if (path === "/api/efp/repository") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } })

      return runtime.runPromise(
        Effect.gen(function* () {
          const service = yield* RunService
          const result = yield* service.repository()

          return Response.json(result)
        }).pipe(Effect.catch((error) => Effect.succeed(json(startFailure(error))))),
        { signal: request.signal },
      )
    }

    if (path !== "/api/efp/runs") return

    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })
    if (request.headers.get("origin") !== options.webOrigin) return json({ code: "invalid-origin" })

    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return json({ code: "invalid-input" })
    }

    return runtime.runPromise(
      Effect.gen(function* () {
        const body = yield* Effect.tryPromise({
          try: () => request.json(),
          catch: () => ({ code: "invalid-input" }) as const,
        })
        const input = yield* decodeStart(body).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
        const service = yield* RunService
        const result = yield* service.start(input).pipe(Effect.mapError(startFailure))

        return Response.json(result, { status: 201 })
      }).pipe(Effect.catch((error) => Effect.succeed(json(error)))),
      { signal: request.signal },
    )
  }

  return { handle, dispose: () => runtime.dispose() }
}
