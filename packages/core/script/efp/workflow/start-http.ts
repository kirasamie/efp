import { StartWorkflow, WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import { gitWorkspaceLayer } from "./git-workspace"
import { RunService, runServiceLayer, startFailure } from "./run-service"
import { runStoreLayer } from "./run-store"

const decodeStart = Schema.decodeUnknownEffect(StartWorkflow, { onExcessProperty: "error" })
const decodeHistory = Schema.decodeUnknownEffect(
  Schema.Struct({
    limit: Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
    query: Schema.Trimmed.check(Schema.isMaxLength(160)),
    cursor: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,256}$/))),
  }),
)
const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const allowedHistoryParams = new Set(["limit", "cursor"])
const localHeaders = { "cache-control": "no-store" }

const failureStatus: Record<WorkflowFailure["code"], number> = {
  "invalid-input": 400,
  "invalid-origin": 403,
  "repo-not-available": 404,
  "run-not-found": 404,
  "head-unborn": 409,
  "git-unavailable": 503,
  "git-timeout": 504,
  "git-failed": 503,
  "revision-changed": 409,
  "request-conflict": 409,
  "service-unavailable": 503,
}

/** Builds the local workflow HTTP routes over a single shared run service. */
export function startWorkflowRoutes(options: {
  readonly repoRoot?: string
  readonly webOrigin: string
  readonly dbPath: string
}) {
  const runtime = ManagedRuntime.make(
    runServiceLayer.pipe(
      Layer.provide(Layer.merge(gitWorkspaceLayer(options.repoRoot), runStoreLayer(options.dbPath))),
    ),
  )
  const json = (body: WorkflowFailure) =>
    Response.json(body, { status: failureStatus[body.code], headers: localHeaders })

  /** Serves only authorized reads of local history and rejects unknown or duplicate query parameters. */
  function readHistory(request: Request, params: URLSearchParams, runId: string | undefined) {
    const fetchSite = request.headers.get("sec-fetch-site")
    if (request.headers.get("x-efp-client") !== "workflow" || (fetchSite !== null && fetchSite !== "same-origin")) {
      return json({ code: "invalid-origin" })
    }
    if ([...params.keys()].some((key) => !allowedHistoryParams.has(key) || params.getAll(key).length !== 1)) {
      return json({ code: "invalid-input" })
    }
    if (runId !== undefined && params.size !== 0) return json({ code: "invalid-input" })
    const encodedQuery = request.headers.get("x-efp-query") ?? ""
    if (encodedQuery.length > 1920 || (runId !== undefined && encodedQuery !== "")) {
      return json({ code: "invalid-input" })
    }

    const program = Effect.gen(function* () {
      const service = yield* RunService
      if (runId !== undefined) {
        const id = yield* decodeRunId(runId).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
        const run = yield* service.get(id).pipe(Effect.mapError(startFailure))
        return Response.json(run, { headers: localHeaders })
      }

      const cursor = params.get("cursor")
      const query = yield* Effect.try({
        try: () => decodeURIComponent(encodedQuery),
        catch: () => ({ code: "invalid-input" }) as const,
      })
      const input = yield* decodeHistory({
        limit: params.get("limit") ?? "20",
        query,
        ...(cursor === null ? {} : { cursor }),
      }).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
      const page = yield* service.history(input).pipe(Effect.mapError(startFailure))
      return Response.json(page, { headers: localHeaders })
    })

    return runtime.runPromise(program.pipe(Effect.catch((error) => Effect.succeed(json(error)))), {
      signal: request.signal,
    })
  }

  /** Dispatches the loopback workflow API and maps failures at the HTTP boundary. */
  async function handle(request: Request, path: string): Promise<Response | undefined> {
    const detail = /^\/api\/efp\/runs\/([^/]+)$/.exec(path)
    if (path !== "/api/efp/repository" && path !== "/api/efp/runs" && !detail) return

    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(request.headers.get("host") ?? "")) {
      return json({ code: "invalid-origin" })
    }

    if (path === "/api/efp/repository") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } })

      return runtime.runPromise(
        Effect.gen(function* () {
          const service = yield* RunService
          const result = yield* service.repository()

          return Response.json(result, { headers: localHeaders })
        }).pipe(Effect.catch((error) => Effect.succeed(json(startFailure(error))))),
        { signal: request.signal },
      )
    }

    if (request.method === "GET") return readHistory(request, new URL(request.url).searchParams, detail?.[1])

    if (detail || request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: detail ? "GET" : "GET, POST" } })
    }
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

        return Response.json(result, { status: 201, headers: localHeaders })
      }).pipe(Effect.catch((error) => Effect.succeed(json(error)))),
      { signal: request.signal },
    )
  }

  return { handle, dispose: () => runtime.dispose() }
}
