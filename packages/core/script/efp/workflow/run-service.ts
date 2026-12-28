import type {
  StartWorkflow,
  WorkflowFailure,
  WorkflowProviderAttempt,
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunClarification,
  WorkflowRunCommand,
  WorkflowRunCommandResult,
  WorkflowRunEventPage,
  WorkflowRunReport,
  WorkflowRunPage,
} from "@opencode/schema/efp-workflow"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import { randomUUID } from "node:crypto"
import { GitWorkspace, type GitWorkspaceError } from "./git-workspace"
import type { CodeRepair } from "./code-receipt"
import { cursorScope, nextRunCursor, readRunCursor } from "./history-cursor"
import { RunStore, normalizeRunSearch, toWorkflowRun, type RunCommandError, type RunStoreError } from "./run-store"

/** Reports a run command conflict or invalid history lookup. */
export class WorkflowRunError extends Schema.TaggedError<WorkflowRunError>()("WorkflowRunError", {
  code: Schema.Literals([
    "repo-not-available",
    "revision-changed",
    "request-conflict",
    "invalid-input",
    "run-not-found",
  ]),
  currentRevision: Schema.optionalKey(Schema.String),
}) {}

type RunError = GitWorkspaceError | WorkflowRunError | RunStoreError | RunCommandError

/** Search parameters decoded and bounded by the local HTTP boundary. */
export interface RunHistoryInput {
  readonly limit: number
  readonly query: string
  readonly cursor?: string
}

/** Program boundary for accepting local runs and retrieving their persisted state. */
export class RunService extends Context.Service<
  RunService,
  {
    /** Reads the current Git pin from the configured worktree. */
    readonly repository: () => Effect.Effect<WorkflowRepository, GitWorkspaceError>
    /** Returns the same run for an identical request even after a process restart. */
    readonly start: (input: StartWorkflow, repair?: CodeRepair) => Effect.Effect<WorkflowRun, RunError>
    /** Pages accepted runs within the configured worktree. */
    readonly history: (input: RunHistoryInput) => Effect.Effect<WorkflowRunPage, RunError>
    /** Opens the requested run only if it belongs to the configured worktree. */
    readonly get: (runId: string) => Effect.Effect<WorkflowRun, RunError>
    /** Reads a persisted run report scoped to the configured worktree. */
    readonly report: (runId: string) => Effect.Effect<WorkflowRunReport, RunError>
    /** Pins a local provider check to the configured worktree and a new or existing receipt. */
    readonly reserveProviderAttempt: (
      runId: string,
      requestId: string,
      attempt: WorkflowProviderAttempt,
    ) => Effect.Effect<{ fresh: boolean; attempt: WorkflowProviderAttempt }, RunError>
    /** Saves the final receipt of an admitted provider check. */
    readonly finishProviderAttempt: (attempt: WorkflowProviderAttempt) => Effect.Effect<void, RunError>
    /** Reads the journal in ascending order for the selected run. */
    readonly events: (runId: string, after: number, limit: number) => Effect.Effect<WorkflowRunEventPage, RunError>
    /** Reads the checkpoint in the same snapshot as the run status and journal position. */
    readonly clarification: (runId: string) => Effect.Effect<WorkflowRunClarification, RunError>
    /** Applies a local pause, continuation, or clarification at a specific journal position. */
    readonly command: (runId: string, input: WorkflowRunCommand) => Effect.Effect<WorkflowRunCommandResult, RunError>
  }
>()("EFP/RunService") {}

/** Converts internal failures into safe transport codes without Git output or database paths. */
export function startFailure(error: RunError): WorkflowFailure {
  if (error._tag === "EFP/RunStoreError") return { code: "service-unavailable" }
  if (error._tag === "WorkflowRunError" && error.currentRevision) {
    return { code: error.code, currentRevision: error.currentRevision }
  }

  return { code: error.code }
}

/** Composes Git snapshots with durable idempotency and scoped history reads. */
export const runServiceLayer = Layer.effect(
  RunService,
  Effect.gen(function* () {
    const git = yield* GitWorkspace
    const store = yield* RunStore
    const admission = yield* Semaphore.make(1)

    /** Compares the recorded admission with the fields the client can supply. */
    function replay(run: WorkflowRun, input: StartWorkflow) {
      if (run.task !== input.task || run.baseRevision !== input.expectedBaseRevision || run.retryOf !== input.retryOf) {
        return Effect.fail(new WorkflowRunError({ code: "request-conflict" }))
      }

      return Effect.succeed({ ...run, status: "accepted" as const })
    }

    const start = Effect.fn("EFP.RunService.start")(function* (input: StartWorkflow, repair?: CodeRepair) {
      if (input.requestId.startsWith("efp-repair-") !== !!repair || (repair && !input.retryOf))
        return yield* new WorkflowRunError({ code: "invalid-input" })
      const repoId = yield* git.identify()
      if (repoId !== input.repoId) return yield* new WorkflowRunError({ code: "repo-not-available" })
      const previous = yield* store.byRequest(repoId, input.requestId)
      if (previous) return yield* replay(toWorkflowRun(previous), input)

      if (input.retryOf !== undefined) yield* store.validateRetryParent(repoId, input.retryOf, repair)

      const repository = yield* git.read()

      if (repository.repoId !== repoId) return yield* new WorkflowRunError({ code: "repo-not-available" })

      if (repository.baseRevision !== input.expectedBaseRevision) {
        // A second service process can accept this request while Git resolves the current HEAD.
        const concurrent = yield* store.byRequest(repoId, input.requestId)
        if (concurrent) return yield* replay(toWorkflowRun(concurrent), input)
        return yield* new WorkflowRunError({ code: "revision-changed", currentRevision: repository.baseRevision })
      }

      const branch = yield* git.prepare({
        repoId, requestId: input.requestId, task: input.task, baseRevision: repository.baseRevision,
      }).pipe(Effect.catch((error) => Effect.gen(function* () {
        const current = yield* git.read().pipe(Effect.orElseSucceed(() => repository))
        if (current.baseRevision !== repository.baseRevision)
          return yield* new WorkflowRunError({ code: "revision-changed", currentRevision: current.baseRevision })
        return yield* error
      })))
      const accepted = yield* store.admit(input, {
        ...repository,
        branch: branch ?? repository.branch,
        runId: randomUUID(),
        task: input.task,
        createdAt: Date.now(),
        status: "accepted",
      }, repair)

      return yield* replay(toWorkflowRun(accepted), input)
    })

    const history = Effect.fn("EFP.RunService.history")(function* (input: RunHistoryInput) {
      const repoId = yield* git.identify()
      const query = normalizeRunSearch(input.query)
      const scope = cursorScope(repoId, query)
      const before =
        input.cursor === undefined
          ? undefined
          : yield* readRunCursor(input.cursor, scope).pipe(Effect.mapError((code) => new WorkflowRunError({ code })))
      const rows = yield* store.list(repoId, { query, limit: input.limit, before })
      const page = rows.slice(0, input.limit)

      return {
        items: page.map(toWorkflowRun),
        nextCursor: rows.length > page.length ? nextRunCursor(scope, page[page.length - 1].sequence) : null,
      }
    })

    const get = Effect.fn("EFP.RunService.get")(function* (runId: string) {
      const repoId = yield* git.identify()
      const row = yield* store.get(repoId, runId)
      if (!row) return yield* new WorkflowRunError({ code: "run-not-found" })

      return toWorkflowRun(row)
    })

    const events = Effect.fn("EFP.RunService.events")(function* (runId: string, after: number, limit: number) {
      const repoId = yield* git.identify()
      const run = yield* store.get(repoId, runId)
      if (!run) return yield* new WorkflowRunError({ code: "run-not-found" })
      const rows = yield* store.events(repoId, runId, after, limit)
      const items = rows.slice(0, limit)

      return { items, nextAfter: rows.length > items.length ? items[items.length - 1].sequence : null }
    })

    const clarification = Effect.fn("EFP.RunService.clarification")(function* (runId: string) {
      const repoId = yield* git.identify()
      const snapshot = yield* store.clarification(repoId, runId)
      if (!snapshot) return yield* new WorkflowRunError({ code: "run-not-found" })

      return snapshot
    })

    const command = Effect.fn("EFP.RunService.command")(function* (runId: string, input: WorkflowRunCommand) {
      const repoId = yield* git.identify()

      return yield* store.command(repoId, runId, input)
    })

    const report = Effect.fn("EFP.RunService.report")(function* (runId: string) {
      const repoId = yield* git.identify()
      const snapshot = yield* store.report(repoId, runId)
      if (!snapshot) return yield* new WorkflowRunError({ code: "run-not-found" })

      return snapshot
    })

    return RunService.of({
      repository: git.read,
      start: (input, repair) => admission.withPermit(start(input, repair)),
      history,
      get,
      events,
      clarification,
      command,
      report,
      reserveProviderAttempt: (runId, requestId, attempt) =>
        git
          .identify()
          .pipe(Effect.flatMap((repoId) => store.reserveProviderAttempt(repoId, runId, requestId, attempt))),
      finishProviderAttempt: store.finishProviderAttempt,
    })
  }),
)
