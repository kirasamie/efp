import { WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import { isWorkflowClient, localHeaders } from "./http-response"
import { RunService, startFailure } from "./run-service"

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)

/** Serves the report for the configured worktree to an explicit local reader. */
export function runReportHttp(request: Request, rawId: string): Effect.Effect<Response, WorkflowFailure, RunService> {
  if (request.method !== "GET") return Effect.succeed(new Response(null, { status: 405, headers: { Allow: "GET" } }))
  if (!isWorkflowClient(request)) return Effect.fail({ code: "invalid-origin" })
  if (new URL(request.url).searchParams.size) return Effect.fail({ code: "invalid-input" })

  return Effect.gen(function* () {
    const runId = yield* decodeRunId(rawId).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
    const service = yield* RunService
    const report = yield* service.report(runId).pipe(Effect.mapError(startFailure))
    return Response.json(report, { headers: localHeaders })
  })
}
