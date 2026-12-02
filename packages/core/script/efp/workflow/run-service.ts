import type {
  StartWorkflow,
  WorkflowFailure,
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunPage,
} from "@opencode/schema/efp-workflow"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import { randomUUID } from "node:crypto"
import { GitWorkspace, type GitWorkspaceError } from "./git-workspace"
import { cursorScope, nextRunCursor, readRunCursor } from "./history-cursor"
import { RunStore, normalizeRunSearch, toWorkflowRun, type RunStoreError } from "./run-store"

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

type RunError = GitWorkspaceError | WorkflowRunError | RunStoreError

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
    readonly start: (input: StartWorkflow) => Effect.Effect<WorkflowRun, RunError>
    /** Pages accepted runs within the configured worktree. */
    readonly history: (input: RunHistoryInput) => Effect.Effect<WorkflowRunPage, RunError>
    /** Opens the requested run only if it belongs to the configured worktree. */
    readonly get: (runId: string) => Effect.Effect<WorkflowRun, RunError>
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
      if (run.task !== input.task || run.baseRevision !== input.expectedBaseRevision) {
        return Effect.fail(new WorkflowRunError({ code: "request-conflict" }))
      }

      return Effect.succeed(run)
    }

    const start = Effect.fn("EFP.RunService.start")(function* (input: StartWorkflow) {
      const repoId = yield* git.identify()
      if (repoId !== input.repoId) return yield* new WorkflowRunError({ code: "repo-not-available" })
      const previous = yield* store.byRequest(repoId, input.requestId)
      if (previous) return yield* replay(toWorkflowRun(previous), input)

      const repository = yield* git.read()

      if (repository.repoId !== repoId) return yield* new WorkflowRunError({ code: "repo-not-available" })

      if (repository.baseRevision !== input.expectedBaseRevision) {
        // A second service process can accept this request while Git resolves the current HEAD.
        const concurrent = yield* store.byRequest(repoId, input.requestId)
        if (concurrent) return yield* replay(toWorkflowRun(concurrent), input)
        return yield* new WorkflowRunError({ code: "revision-changed", currentRevision: repository.baseRevision })
      }

      const accepted = yield* store.admit(input, {
        ...repository,
        runId: randomUUID(),
        task: input.task,
        createdAt: Date.now(),
        status: "accepted",
      })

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

    return RunService.of({ repository: git.read, start: (input) => admission.withPermit(start(input)), history, get })
  }),
)
