import { WorkflowGithubPrSnapshot, type WorkflowGithubPrRequest } from "@opencode/schema/efp-github"
import { WorkflowRunId } from "@opencode/schema/efp-workflow"
import { Context, Effect, Layer, Schema } from "effect"
import { GitStartError, requestWorkflow } from "./git-start-client"

/** Loads a GitHub review snapshot for a persisted local run. */
export class GithubPrClient extends Context.Service<
  GithubPrClient,
  {
    /** Inspects a PR only for its supplied head SHA. */
    readonly inspect: (
      runId: string,
      input: WorkflowGithubPrRequest,
    ) => Effect.Effect<WorkflowGithubPrSnapshot, GitStartError>
  }
>()("EFP/GithubPrClient") {}

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeSnapshot = Schema.decodeUnknownEffect(WorkflowGithubPrSnapshot, { onExcessProperty: "error" })

/** Uses the same-origin Workflow transport with a strictly decoded response. */
export const githubPrHttpLayer = Layer.succeed(
  GithubPrClient,
  GithubPrClient.of({
    inspect: (runId, input) =>
      Effect.gen(function* () {
        const id = yield* decodeRunId(runId).pipe(Effect.mapError(() => new GitStartError({ code: "run-not-found" })))
        return yield* requestWorkflow(
          `/api/efp/runs/${encodeURIComponent(id)}/github-pr`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) },
          decodeSnapshot,
        )
      }),
  }),
)

/** Runs the inspection against the active client layer. */
export function inspectGithubPr(runId: string, input: WorkflowGithubPrRequest) {
  return Effect.flatMap(GithubPrClient, (client) => client.inspect(runId, input))
}
