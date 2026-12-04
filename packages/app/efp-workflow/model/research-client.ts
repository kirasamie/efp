import { WorkflowResearchResponse, type WorkflowResearchStart } from "@opencode/schema/efp-routing"
import { WorkflowRunId } from "@opencode/schema/efp-workflow"
import { Context, Effect, Layer, Schema } from "effect"
import { GitStartError, requestWorkflow } from "./git-start-client"

type ResearchResponse = typeof WorkflowResearchResponse.Type

/** Reads a saved receipt and starts a fixture only through the explicit start operation. */
export class ResearchClient extends Context.Service<
  ResearchClient,
  {
    /** Loads the saved receipt without starting either role. */
    readonly read: (runId: string) => Effect.Effect<ResearchResponse, GitStartError>
    /** Requests one fixture execution for this run. */
    readonly start: (runId: string, input: WorkflowResearchStart) => Effect.Effect<ResearchResponse, GitStartError>
  }
>()("EFP/ResearchClient") {}

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeResponse = Schema.decodeUnknownEffect(WorkflowResearchResponse, { onExcessProperty: "error" })

/** Uses the Workflow same-origin transport and decodes each run-scoped receipt. */
function request(runId: string, init: RequestInit) {
  return Effect.gen(function* () {
    const id = yield* decodeRunId(runId).pipe(Effect.mapError(() => new GitStartError({ code: "run-not-found" })))
    const response = yield* requestWorkflow(`/api/efp/runs/${encodeURIComponent(id)}/research`, init, decodeResponse)
    if (response.receipt && response.receipt.runId !== id) return yield* new GitStartError({ code: "invalid-response" })
    return response
  })
}

/** Supplies the Workflow HTTP implementation for research reads and explicit starts. */
export const researchHttpLayer = Layer.succeed(
  ResearchClient,
  ResearchClient.of({
    read: (runId) => request(runId, { method: "GET" }),
    start: (runId, input) =>
      request(runId, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
  }),
)
