import { randomBytes } from "node:crypto"
import { StartWorkflow, WorkflowRunId } from "@opencode/schema/efp-workflow"
import { Effect, Exit, type Fiber, Layer, ManagedRuntime, Match, Schema, Scope } from "effect"
import { desktopTraceHttp } from "./desktop-trace-http"
import { codeExecutionHttp } from "./code-execution-http"
import { codeRepairHttp } from "./code-repair-http"
import { validateCodeConnections, type CodeConnections } from "./code-connections"
import type { ManualModels } from "./code-receipt"
import { codeRuntimeLayer } from "../workflow-runtime"
import { readCodeVerificationConfig } from "./code-verification-config"
import { desktopTraceSourceLayer, type DesktopTraceConfig } from "./desktop-trace-source"
import { gitWorkspaceLayer } from "./git-workspace"
import { githubPrHttp } from "./github-pr-http"
import { githubPrLayer, type GithubPrConfig, type GithubPrPolicy } from "./github-pr-service"
import { failureResponse, isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import { providerAttemptHttp } from "./provider-attempt-http"
import { providerObservationLayer, type ProviderObservationConfig } from "./provider-observation"
import { providerTextLayer, type ProviderTextConfig, type ProviderTextConnection } from "./provider-text"
import { researchHttp } from "./research-http"
import { researchFixtureLayer, type ResearchRoles } from "./research-roles"
import { researchProviderId, researchProviderLayer } from "./research-provider"
import type { ResearchExecutionConfig } from "./research-execution"
import { routingHttp } from "./routing-http"
import { RoutingService, routingServiceLayer } from "./routing-service"
import { runClarificationHttp } from "./run-clarification-http"
import { runEventHttp } from "./run-event-http"
import { runReportHttp } from "./run-report-http"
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

/** Applies the EFP integration branch and CI rules to its GitHub inspector. */
const githubReviewPolicy: GithubPrPolicy = {
  targetBranch: "develop",
  reviewSources: new Set([".github/workflows/triage-pr-standards.yml"]),
  requiredWorkflows: new Map([
    [".github/workflows/efp-workflow.yml", "EFP workflow checks"],
    [".github/workflows/efp-pr-template.yml", "EFP PR template"],
    [".github/workflows/check-test.yml", "check-test"],
    [".github/workflows/check-bot-scope.yml", "check-bot-scope"],
  ]),
  blockingLabel: (name) => /^(?:needs:(?:compliance|title|issue)|do.?not.?merge|blocked)$/i.test(name),
  complianceComment: (login, body) =>
    login.toLowerCase() === "github-actions[bot]" && body.includes("<!-- issue-compliance -->"),
}

/** Builds the local workflow HTTP routes over a single shared run service. */
export function startWorkflowRoutes(options: {
  readonly repoRoot?: string
  readonly gitBaseBranch?: string
  readonly codeVerificationCommandsJson?: string
  readonly desktopTrace?: DesktopTraceConfig
  readonly webOrigin: string
  readonly dbPath: string
  readonly providerConfig?: ProviderTextConfig
  readonly providerOptions?: Parameters<typeof providerTextLayer>[1]
  readonly codeProvider?: ProviderTextConnection
  readonly codeConnections?: CodeConnections
  readonly manualModels?: ManualModels
  readonly observationConfig?: ProviderObservationConfig
  readonly routingProfilePath?: string
  readonly researchFixture?: boolean
  readonly researchProvider?: ProviderTextConnection
  readonly researchRoles?: Layer.Layer<ResearchRoles>
  readonly githubPr?: GithubPrConfig
}) {
  validateCodeConnections(options.providerConfig ?? options.codeProvider, options.codeConnections)
  const store = runStoreLayer(options.dbPath)
  const verificationConfig = readCodeVerificationConfig(options.codeVerificationCommandsJson)
  const live = options.researchFixture ? undefined : options.researchProvider
  const researchConfig: ResearchExecutionConfig | undefined = live
    ? {
        mode: "live",
        provider: live.provider,
        connectionId: researchProviderId(live),
        confirmationId: randomBytes(32).toString("hex"),
      }
    : options.researchFixture
      ? { mode: "fixture" }
      : undefined
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      runServiceLayer.pipe(Layer.provide(Layer.merge(gitWorkspaceLayer(options.repoRoot, options.gitBaseBranch), store))),
      providerTextLayer(options.providerConfig, options.providerOptions),
      codeRuntimeLayer,
      providerObservationLayer(options.observationConfig),
      githubPrLayer(githubReviewPolicy, options.githubPr),
      desktopTraceSourceLayer(options.desktopTrace, options.repoRoot),
      store,
      options.researchRoles ?? (live ? researchProviderLayer(live, options.providerOptions) : researchFixtureLayer),
    ),
  )
  const routingRuntime = ManagedRuntime.make(routingServiceLayer(options.routingProfilePath, options.manualModels?.map(({ id }) => id)))
  const executionScope = Scope.makeUnsafe()
  const activeCode = new Map<string, Fiber.Fiber<void>>()

  /** Serves only authorized reads of local history and rejects unknown or duplicate query parameters. */
  function readHistory(request: Request, params: URLSearchParams, runId: string | undefined) {
    if (!isWorkflowClient(request)) return failureResponse({ code: "invalid-origin" })
    if ([...params.keys()].some((key) => !allowedHistoryParams.has(key) || params.getAll(key).length !== 1)) {
      return failureResponse({ code: "invalid-input" })
    }
    if (runId !== undefined && params.size !== 0) return failureResponse({ code: "invalid-input" })
    const encodedQuery = request.headers.get("x-efp-query") ?? ""
    if (encodedQuery.length > 1920 || (runId !== undefined && encodedQuery !== "")) {
      return failureResponse({ code: "invalid-input" })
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

    return runtime.runPromise(program.pipe(Effect.catch((error) => Effect.succeed(failureResponse(error)))), {
      signal: request.signal,
    })
  }

  /** Dispatches the loopback workflow API and maps failures at the HTTP boundary. */
  async function handle(request: Request, path: string): Promise<Response | undefined> {
    const detail = /^\/api\/efp\/runs\/([^/]+)$/.exec(path)
    const journal =
      /^\/api\/efp\/runs\/([^/]+)\/(events|commands|report|provider-attempts|clarification|github-pr|research|desktop-trace|code-execution|repair)$/.exec(
        path,
      )
    const routing = path === "/api/efp/routing/catalog" || path === "/api/efp/routing/preview"
    if (path !== "/api/efp/repository" && path !== "/api/efp/runs" && !detail && !journal && !routing) return

    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(request.headers.get("host") ?? "")) {
      return failureResponse({ code: "invalid-origin" })
    }

    if (routing) {
      const endpoint = path === "/api/efp/routing/catalog" ? "catalog" : "preview"
      return routingRuntime.runPromise(routingHttp(request, endpoint, options.webOrigin), { signal: request.signal })
    }

    if (journal) {
      if (journal[2] === "repair") {
        return runtime.runPromise(
          codeRepairHttp(request, journal[1], options.webOrigin).pipe(
            Effect.catch((error) => Effect.succeed(failureResponse(error))),
          ), { signal: request.signal },
        )
      }
      if (journal[2] === "code-execution") {
        const routing = await routingRuntime.runPromise(RoutingService, { signal: request.signal })
        return runtime.runPromise(
          codeExecutionHttp(request, journal[1], { ...options, activeCode, executionScope, verificationConfig }).pipe(
            Effect.provideService(RoutingService, routing),
            Effect.catch((error) => Effect.succeed(failureResponse(error))),
          ),
          { signal: request.signal },
        )
      }
      if (journal[2] === "provider-attempts") {
        const routing = await routingRuntime.runPromise(RoutingService, { signal: request.signal })
        return runtime.runPromise(
          providerAttemptHttp(request, journal[1], options.webOrigin, options.providerConfig).pipe(
            Effect.provideService(RoutingService, routing),
            Effect.catch((error) => Effect.succeed(failureResponse(error))),
          ),
          { signal: request.signal },
        )
      }
      if (journal[2] === "research") {
        const routing = await routingRuntime.runPromise(RoutingService, { signal: request.signal })
        return runtime.runPromise(
          researchHttp(request, journal[1], options.webOrigin, researchConfig).pipe(
            Effect.provideService(RoutingService, routing),
            Effect.catch((error) => Effect.succeed(failureResponse(error))),
          ),
          { signal: request.signal },
        )
      }
      const kind = journal[2]
      const effect = Match.value(kind).pipe(
        Match.when("desktop-trace", () => desktopTraceHttp(request, journal[1], options.webOrigin)),
        Match.when("report", () => runReportHttp(request, journal[1])),
        Match.when("clarification", () => runClarificationHttp(request, journal[1], options.webOrigin)),
        Match.when("github-pr", () => githubPrHttp(request, journal[1], options.webOrigin)),
        Match.orElse(() => runEventHttp(request, journal[1], kind === "events", options.webOrigin)),
      )
      return runtime.runPromise(effect.pipe(Effect.catch((error) => Effect.succeed(failureResponse(error)))), {
        signal: request.signal,
      })
    }

    if (path === "/api/efp/repository") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } })

      return runtime.runPromise(
        Effect.gen(function* () {
          const service = yield* RunService
          const result = yield* service.repository()

          return Response.json(result, { headers: localHeaders })
        }).pipe(Effect.catch((error) => Effect.succeed(failureResponse(startFailure(error))))),
        { signal: request.signal },
      )
    }

    if (request.method === "GET") return readHistory(request, new URL(request.url).searchParams, detail?.[1])

    if (detail || request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: detail ? "GET" : "GET, POST" } })
    }
    if (request.headers.get("origin") !== options.webOrigin) return failureResponse({ code: "invalid-origin" })
    if (!isJsonRequest(request)) return failureResponse({ code: "invalid-input" })

    return runtime.runPromise(
      Effect.gen(function* () {
        const body = yield* readJsonBody(request)
        const input = yield* decodeStart(body).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
        const service = yield* RunService
        const result = yield* service.start(input).pipe(Effect.mapError(startFailure))

        return Response.json(result, { status: 201, headers: localHeaders })
      }).pipe(Effect.catch((error) => Effect.succeed(failureResponse(error)))),
      { signal: request.signal },
    )
  }

  return {
    handle,
    async dispose() {
      await Effect.runPromise(Scope.close(executionScope, Exit.void))
      await Promise.all([runtime.dispose(), routingRuntime.dispose()])
    },
  }
}
