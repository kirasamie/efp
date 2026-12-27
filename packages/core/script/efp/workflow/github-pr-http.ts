import { WorkflowGithubPrRequest } from "@opencode/schema/efp-github"
import { WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import { GithubPrService } from "./github-pr-service"
import { isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import { RunService, startFailure } from "./run-service"
import { RunStore } from "./run-store"

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeInput = Schema.decodeUnknownEffect(WorkflowGithubPrRequest, { onExcessProperty: "error" })
const invalidInput = () => ({ code: "invalid-input" }) as const

/** Checks a GitHub PR only after verifying the local run's workspace and branch. */
export function githubPrHttp(
  request: Request,
  rawId: string,
  webOrigin: string,
): Effect.Effect<Response, WorkflowFailure, RunService | RunStore | GithubPrService> {
  if (request.method !== "POST") {
    return Effect.succeed(new Response(null, { status: 405, headers: { ...localHeaders, Allow: "POST" } }))
  }
  if (!isWorkflowClient(request) || request.headers.get("origin") !== webOrigin) {
    return Effect.fail({ code: "invalid-origin" })
  }
  if (new URL(request.url).searchParams.size || !isJsonRequest(request)) return Effect.fail(invalidInput())

  return Effect.gen(function* () {
    const runId = yield* decodeRunId(rawId).pipe(Effect.mapError(invalidInput))
    const body = yield* readJsonBody(request)
    const input = yield* decodeInput(body).pipe(Effect.mapError(invalidInput))
    const runs = yield* RunService
    const run = yield* runs.get(runId).pipe(Effect.mapError(startFailure))
    const github = yield* GithubPrService
    const snapshot = yield* github.inspect(input, run.branch, run.baseRevision)
    const store = yield* RunStore
    yield* store.code.publication(run, { ...input, snapshot }).pipe(Effect.mapError(startFailure))
    return Response.json(snapshot, { headers: localHeaders })
  })
}
