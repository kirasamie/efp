import type { StartWorkflow, WorkflowFailure, WorkflowRepository, WorkflowRun } from "@opencode/schema/efp-workflow"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import { randomUUID } from "node:crypto"
import { GitWorkspace, type GitWorkspaceError } from "./git-workspace"

/** Reports a changed Git revision or an idempotency key reused with different input. */
export class WorkflowStartError extends Schema.TaggedError<WorkflowStartError>()("WorkflowStartError", {
  code: Schema.Literals(["repo-not-available", "revision-changed", "request-conflict"]),
  currentRevision: Schema.optionalKey(Schema.String),
}) {}

/** Program boundary for reading the Git context and accepting a local run. */
export class RunService extends Context.Service<
  RunService,
  {
    readonly repository: () => Effect.Effect<WorkflowRepository, GitWorkspaceError>
    readonly start: (input: StartWorkflow) => Effect.Effect<WorkflowRun, GitWorkspaceError | WorkflowStartError>
  }
>()("EFP/RunService") {}

/** Converts internal failures into the public error envelope without exposing Git output. */
export function startFailure(error: GitWorkspaceError | WorkflowStartError): WorkflowFailure {
  if (error._tag === "WorkflowStartError" && error.currentRevision) {
    return { code: error.code, currentRevision: error.currentRevision }
  }

  return { code: error.code }
}

/** Holds accepted runs until persistence is installed and serializes concurrent admissions. */
export const runServiceLayer = Layer.effect(
  RunService,
  Effect.gen(function* () {
    const git = yield* GitWorkspace
    const lock = yield* Semaphore.make(1)
    const requests = new Map<string, { readonly command: StartWorkflow; readonly run: WorkflowRun }>()

    const start = Effect.fn("EFP.RunService.start")(function* (input: StartWorkflow) {
      const previous = requests.get(input.requestId)

      if (previous) {
        if (
          previous.command.repoId !== input.repoId ||
          previous.command.task !== input.task ||
          previous.command.expectedBaseRevision !== input.expectedBaseRevision
        ) {
          return yield* new WorkflowStartError({ code: "request-conflict" })
        }

        return previous.run
      }

      const repository = yield* git.read()

      if (repository.repoId !== input.repoId) return yield* new WorkflowStartError({ code: "repo-not-available" })

      if (repository.baseRevision !== input.expectedBaseRevision) {
        return yield* new WorkflowStartError({ code: "revision-changed", currentRevision: repository.baseRevision })
      }

      const run: WorkflowRun = {
        ...repository,
        runId: randomUUID(),
        task: input.task,
        createdAt: Date.now(),
        status: "accepted",
      }
      requests.set(input.requestId, { command: input, run })

      return run
    })

    return RunService.of({ repository: git.read, start: (input) => lock.withPermit(start(input)) })
  }),
)
