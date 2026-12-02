import { WorkflowFailure, WorkflowRepository, WorkflowRun, type StartWorkflow } from "@opencode/schema/efp-workflow"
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
  }
>()("EFP/GitStartClient") {}

const decodeRepository = Schema.decodeUnknownEffect(WorkflowRepository)
const decodeRun = Schema.decodeUnknownEffect(WorkflowRun)
const decodeFailure = Schema.decodeUnknownEffect(WorkflowFailure)

/** Validates the HTTP envelope and propagates interruption to the browser request. */
function request<A>(path: string, init: RequestInit, decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>) {
  return Effect.gen(function* () {
    const { response, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(path, { ...init, signal, cache: "no-store" })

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
