import {
  WorkflowFailure,
  WorkflowProviderAttempt,
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunClarification,
  WorkflowRunCommandResult,
  WorkflowRunEventPage,
  WorkflowRunId,
  WorkflowRunPage,
  WorkflowRunReport,
  type StartWorkflow,
  type WorkflowRunCommand,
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
    readonly report: (runId: string) => Effect.Effect<WorkflowRunReport, GitStartError>
    /** Reads the clarification snapshot for the current run. */
    readonly clarification: (runId: string) => Effect.Effect<WorkflowRunClarification, GitStartError>
    readonly testProvider: (runId: string, requestId: string) => Effect.Effect<WorkflowProviderAttempt, GitStartError>
    readonly events: (runId: string, input: EventPageQuery) => Effect.Effect<WorkflowRunEventPage, GitStartError>
    readonly command: (
      runId: string,
      input: WorkflowRunCommand,
    ) => Effect.Effect<WorkflowRunCommandResult, GitStartError>
  }
>()("EFP/GitStartClient") {}

const decodeRepository = Schema.decodeUnknownEffect(WorkflowRepository)
const decodeRun = Schema.decodeUnknownEffect(WorkflowRun)
const decodeRunPage = Schema.decodeUnknownEffect(WorkflowRunPage)
const decodeReport = Schema.decodeUnknownEffect(WorkflowRunReport)
const decodeClarification = Schema.decodeUnknownEffect(WorkflowRunClarification, { onExcessProperty: "error" })
const decodeAttempt = Schema.decodeUnknownEffect(WorkflowProviderAttempt)
const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeFailure = Schema.decodeUnknownEffect(WorkflowFailure)
const decodeEvents = Schema.decodeUnknownEffect(WorkflowRunEventPage)
const decodeCommandResult = Schema.decodeUnknownEffect(WorkflowRunCommandResult)

/** Search and cursor values for one history page. */
export type RunPageQuery = {
  readonly limit: number
  readonly query: string
  readonly cursor?: string
}

/** Continuation position for an ascending page of persisted run events. */
export type EventPageQuery = {
  readonly limit: number
  readonly after?: number
}

/** Validates the HTTP envelope and propagates interruption to the browser request. */
export function requestWorkflow<A>(
  path: string,
  init: RequestInit,
  decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
) {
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

/** Checks a run identifier before addressing one of its HTTP endpoints. */
function runRequest<A>(
  runId: string,
  suffix: string,
  init: RequestInit,
  decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
) {
  return decodeRunId(runId).pipe(
    Effect.mapError(() => new GitStartError({ code: "run-not-found" })),
    Effect.flatMap((id) => requestWorkflow(`/api/efp/runs/${encodeURIComponent(id)}${suffix}`, init, decode)),
  )
}

/** Real same-origin transport supplied to the panel at its runtime boundary. */
export const gitStartHttpLayer = Layer.succeed(
  GitStartClient,
  GitStartClient.of({
    repository: () => requestWorkflow("/api/efp/repository", { method: "GET" }, decodeRepository),
    list: ({ limit, query, cursor }) => {
      const params = new URLSearchParams({ limit: String(limit) })

      if (cursor) params.set("cursor", cursor)

      // Avoid placing user search text in the URL printed by the local proxy on errors.
      const headers = query ? { "X-EFP-Query": encodeURIComponent(query.toWellFormed()) } : undefined
      return requestWorkflow(`/api/efp/runs?${params}`, { method: "GET", headers }, decodeRunPage)
    },
    run: (runId) => runRequest(runId, "", { method: "GET" }, decodeRun),
    report: (runId) => runRequest(runId, "/report", { method: "GET" }, decodeReport),
    clarification: (runId) => runRequest(runId, "/clarification", { method: "GET" }, decodeClarification),
    testProvider: (runId, requestId) =>
      runRequest(
        runId,
        "/provider-attempts",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId }) },
        decodeAttempt,
      ),
    events: (runId, { limit, after }) => {
      const params = new URLSearchParams({ limit: String(limit) })

      if (after !== undefined) params.set("after", String(after))

      return runRequest(runId, `/events?${params}`, { method: "GET" }, decodeEvents)
    },
    command: (runId, input) =>
      runRequest(
        runId,
        "/commands",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        },
        decodeCommandResult,
      ),
    start: (input) =>
      requestWorkflow(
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

/** Reads the recorded evidence and measurements for one persisted run. */
export const readGitReport = Effect.fnUntraced(function* (runId: string) {
  const client = yield* GitStartClient

  return yield* client.report(runId)
})

/** Performs one explicitly requested synthetic provider check. */
export const testGitProvider = Effect.fnUntraced(function* (runId: string, requestId: string) {
  const client = yield* GitStartClient
  return yield* client.testProvider(runId, requestId)
})

/** Reads the current run status and one page of its persisted journal. */
export const readGitJournal = Effect.fnUntraced(function* (runId: string, input: EventPageQuery) {
  const client = yield* GitStartClient
  const events = yield* client.events(runId, input)
  const run = yield* client.run(runId)

  return { run, events }
})

/** Reads the current question and resolution through the injected workflow client. */
export const readGitClarification = Effect.fnUntraced(function* (runId: string) {
  const client = yield* GitStartClient
  return yield* client.clarification(runId)
})

/** Applies an explicit control action to the run at an observed journal position. */
export const sendGitRunCommand = Effect.fnUntraced(function* (runId: string, input: WorkflowRunCommand) {
  const client = yield* GitStartClient

  return yield* client.command(runId, input)
})
