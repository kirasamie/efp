import {
  WorkflowFailure,
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunId,
  WorkflowRunPage,
  type StartWorkflow,
} from "@opencode/schema/efp-workflow"
import { Context, Data, Effect, Layer, Schema } from "effect"

/** Expected transport and domain errors from the local workflow API. */
export class GitStartError extends Data.TaggedError("GitStartError")<{
  readonly code: WorkflowFailure["code"] | "network-unavailable" | "invalid-response"
  readonly currentRevision?: string
}> {}

/** Client boundary for inspecting the configured Git workspace and accepting a run. */
export class GitStartClient extends Context.Service<
  GitStartClient,
  {
    readonly repository: () => Effect.Effect<WorkflowRepository, GitStartError>
    readonly start: (input: StartWorkflow) => Effect.Effect<WorkflowRun, GitStartError>
    readonly list: (input: RunPageQuery) => Effect.Effect<WorkflowRunPage, GitStartError>
    readonly run: (runId: string) => Effect.Effect<WorkflowRun, GitStartError>
  }
>()("EFP/GitStartClient") {}

const decodeRepository = Schema.decodeUnknownEffect(WorkflowRepository)
const decodeRun = Schema.decodeUnknownEffect(WorkflowRun)
const decodeRunPage = Schema.decodeUnknownEffect(WorkflowRunPage)
const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeFailure = Schema.decodeUnknownEffect(WorkflowFailure)

/** Search and cursor values for one history page. */
export type RunPageQuery = {
  readonly limit: number
  readonly query: string
  readonly cursor?: string
}

/** Validates the HTTP envelope and propagates interruption to the browser request. */
function request<A>(path: string, init: RequestInit, decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>) {
  return Effect.gen(function* () {
    const { response, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const headers = new Headers(init.headers)
        headers.set("X-EFP-Client", "workflow")
        const response = await fetch(path, { ...init, headers, signal, cache: "no-store", credentials: "same-origin" })

        try {
          const body: unknown = await response.json()

          return { response, body }
        } catch {
          const gatewayUnavailable = [502, 503, 504].includes(response.status)
          throw new GitStartError({ code: gatewayUnavailable ? "service-unavailable" : "invalid-response" })
        }
      },
      catch: (cause) => (cause instanceof GitStartError ? cause : new GitStartError({ code: "network-unavailable" })),
    })

    if (!response.ok) {
      const failure = yield* decodeFailure(body).pipe(
        Effect.mapError(() => new GitStartError({ code: "invalid-response" })),
      )

      return yield* new GitStartError(failure)
    }

    return yield* decode(body).pipe(Effect.mapError(() => new GitStartError({ code: "invalid-response" })))
  })
}

/** Real same-origin transport supplied to the panel at its runtime boundary. */
export const gitStartHttpLayer = Layer.succeed(
  GitStartClient,
  GitStartClient.of({
    repository: () => request("/api/efp/repository", { method: "GET" }, decodeRepository),
    list: ({ limit, query, cursor }) => {
      const params = new URLSearchParams({ limit: String(limit) })

      if (cursor) params.set("cursor", cursor)

      // Avoid placing user search text in the URL printed by the local proxy on errors.
      const headers = query ? { "X-EFP-Query": encodeURIComponent(query.toWellFormed()) } : undefined
      return request(`/api/efp/runs?${params}`, { method: "GET", headers }, decodeRunPage)
    },
    run: (runId) =>
      decodeRunId(runId).pipe(
        Effect.mapError(() => new GitStartError({ code: "run-not-found" })),
        Effect.flatMap((id) => request(`/api/efp/runs/${encodeURIComponent(id)}`, { method: "GET" }, decodeRun)),
      ),
    start: (input) =>
      request(
        "/api/efp/runs",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        },
        decodeRun,
      ),
  }),
)

/** Reads the current Git branch and base revision. */
export const readGitRepository = Effect.fnUntraced(function* () {
  const client = yield* GitStartClient

  return yield* client.repository()
})

/** Submits a task pinned to the Git context the requester saw. */
export const startGitRun = Effect.fnUntraced(function* (input: StartWorkflow) {
  const client = yield* GitStartClient

  return yield* client.start(input)
})

/** Reads a page using the server cursor for the current search. */
export const listGitRuns = Effect.fnUntraced(function* (input: RunPageQuery) {
  const client = yield* GitStartClient

  return yield* client.list(input)
})

/** Looks up one persisted run by its full identifier. */
export const readGitRun = Effect.fnUntraced(function* (runId: string) {
  const client = yield* GitStartClient

  return yield* client.run(runId)
})
