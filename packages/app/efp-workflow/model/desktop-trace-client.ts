import { EfpWorkflowTraceSnapshot, type EfpWorkflowTraceCommand } from "@opencode/schema/efp-session-trace"
import { WorkflowRunId } from "@opencode/schema/efp-workflow"
import { Context, Effect, Layer, Schema } from "effect"
import { GitStartError, requestWorkflow } from "./git-start-client"

type Snapshot = typeof EfpWorkflowTraceSnapshot.Type

/** The two explicit local trace actions shared by the panel and transport. */
export type DesktopTraceCommand = typeof EfpWorkflowTraceCommand.Type

/** Reads saved trace state and requests only explicitly chosen local actions. */
export class DesktopTraceClient extends Context.Service<
  DesktopTraceClient,
  {
    /** Loads the saved snapshot for an existing Workflow run. */
    readonly read: (runId: string) => Effect.Effect<Snapshot, GitStartError>
    /** Binds one exact session/message pair or explicitly imports new trace records. */
    readonly command: (runId: string, command: DesktopTraceCommand) => Effect.Effect<Snapshot, GitStartError>
  }
>()("EFP/DesktopTraceClient") {}

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeSnapshot = Schema.decodeUnknownEffect(EfpWorkflowTraceSnapshot, { onExcessProperty: "error" })

/** Uses the Workflow same-origin transport and validates the bounded DTO. */
function request(runId: string, init: RequestInit) {
  return Effect.gen(function* () {
    const id = yield* decodeRunId(runId).pipe(Effect.mapError(() => new GitStartError({ code: "run-not-found" })))
    return yield* requestWorkflow(`/api/efp/runs/${encodeURIComponent(id)}/desktop-trace`, init, decodeSnapshot)
  })
}

/** Supplies the locally scoped Desktop trace HTTP client. */
export const desktopTraceHttpLayer = Layer.succeed(
  DesktopTraceClient,
  DesktopTraceClient.of({
    read: (runId) => request(runId, { method: "GET" }),
    command: (runId, command) =>
      request(runId, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(command),
      }),
  }),
)
