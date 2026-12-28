import { WorkflowGithubPrRequest } from "@opencode/schema/efp-github"
import { WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import { canRepairCode, validCodeAssignments, type CodeRepair } from "./code-receipt"
import { reviewedCommit } from "./code-publication"
import { GithubPrService } from "./github-pr-service"
import { isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import { RunService, startFailure } from "./run-service"
import { RunStore } from "./run-store"

const decodeInput = Schema.decodeUnknownEffect(Schema.Union([
  Schema.Struct({ reason: Schema.Literals(["review", "test", "audit", "operator"]) }),
  Schema.Struct({ reason: Schema.Literal("operator"), retryFailedPlan: WorkflowRunId }),
  Schema.Struct({ reason: Schema.Literal("ci"), ...WorkflowGithubPrRequest.fields }),
]), { onExcessProperty: "error" })
const invalid = () => ({ code: "invalid-input" }) as const
const blocked = () => Effect.fail<WorkflowFailure>({ code: "invalid-transition" })

/** Prepare one idempotent child. Only server evidence supplies feedback, never a request body or a raw log. */
export function codeRepairHttp(request: Request, rawId: string, webOrigin: string):
  Effect.Effect<Response, WorkflowFailure, RunService | RunStore | GithubPrService> {
  if (request.method !== "POST")
    return Effect.succeed(new Response(null, { status: 405, headers: { ...localHeaders, Allow: "POST" } }))
  if (!isWorkflowClient(request) || request.headers.get("origin") !== webOrigin) return Effect.fail({ code: "invalid-origin" })
  if (new URL(request.url).searchParams.size || !isJsonRequest(request)) return Effect.fail(invalid())
  return Effect.gen(function* () {
    const runId = yield* Schema.decodeUnknownEffect(WorkflowRunId)(rawId).pipe(Effect.mapError(invalid))
    const input = yield* decodeInput(yield* readJsonBody(request)).pipe(Effect.mapError(invalid))
    const runs = yield* RunService
    const store = yield* RunStore
    const run = yield* runs.get(runId).pipe(Effect.mapError(startFailure))
    const code = yield* store.code.get(runId).pipe(Effect.mapError(startFailure))
    if (run.retryOf || run.status !== "accepted" || !code || !canRepairCode(code, input.reason) ||
        code.attemptId !== run.runId || code.revision !== run.baseRevision) return yield* blocked()
    const clarification = yield* store.clarification(run.repoId, runId).pipe(Effect.mapError(startFailure))
    if (!clarification || clarification.checkpoint) return yield* blocked()

    let repair: CodeRepair
    if (input.reason === "ci") {
      if (!code.tree || !code.humanReview || !run.branch || code.branch !== run.branch ||
          reviewedCommit(run.baseRevision, code.tree, code.humanReview.decidedAt).head !== input.headSha)
        return yield* blocked()
      const github = yield* GithubPrService
      const snapshot = yield* github.inspect({ pullNumber: input.pullNumber, headSha: input.headSha }, run.branch, run.baseRevision)
      const failures = snapshot.findings.filter((entry) => entry.failedWorkflow && entry.state === "blocked" &&
        (entry.label === "EFP workflow checks" || entry.label === "check-test"))
      if (snapshot.state !== "blocked" || snapshot.headSha !== input.headSha || !failures.length ||
          snapshot.findings.some((finding) => finding.state === "pending" ||
            (finding.state === "blocked" && !failures.includes(finding)))) return yield* blocked()
      repair = { ...input, comment: "Failed CI on the previous patch: " + failures.map((entry) => entry.label).join(", ") }
    } else if (input.reason === "test") {
      const failed = code.verification?.commands.find((check) => check.status === "failed")
      if (!failed) return yield* blocked()
      const safe = /^[\p{L}\p{N} ()_.-]{1,120}$/u.test(failed.label)
      repair = { reason: "test", comment: "Failed local check: " + (safe ? failed.label : "verification") +
        " (exit " + failed.exitCode + "). Recheck the implementation and test expectations." }
    } else {
      const comment = input.reason === "review" ? code.reviewFeedback :
        input.reason === "operator" ? code.humanReview?.comment : code.audit?.comment
      if (!comment?.trim() || /\b[a-z]:[\\/]|\\\\|(?:^|\s)\/(?:home|users|private|opt|usr|tmp|var|etc|mnt|root)\//i.test(comment))
        return yield* blocked()
      repair = { reason: input.reason, comment: comment.trim() }
    }
    if (code.tree) {
      if (!code.batch || !code.subtasks || !validCodeAssignments(code.batch, code.subtasks, code.changedPaths))
        return yield* blocked()
      repair = { ...repair, tree: code.tree, reusePlan: true }
    }
    let requestId = "efp-repair-" + createHash("sha256").update(runId).digest("hex")
    // Explicit recovery is restricted to the first failed assignment, before any developer dispatch.
    // Replays reference the same child. Neither an ambiguous failure nor a second recovery is eligible.
    if ("retryFailedPlan" in input) {
      const first = yield* store.byRequest(run.repoId, requestId).pipe(Effect.mapError(startFailure))
      if (!repair.tree || first?.runId !== input.retryFailedPlan || first.retryOf !== runId ||
          first.status !== "accepted" || first.baseRevision !== run.baseRevision) return yield* blocked()
      const failed = yield* store.code.get(first.runId).pipe(Effect.mapError(startFailure))
      if (failed?.status !== "failed" || failed.failure !== "invalid-assignment" || failed.taskId !== runId ||
          failed.repair?.reason !== "operator" || failed.repair.tree !== repair.tree || failed.repair.reusePlan ||
          failed.retryAllowed === false || failed.subtasks || failed.changedPaths.length || failed.tree ||
          failed.phaseUsage?.analysing?.totalAttempts !== 2 || failed.usage?.totalAttempts !== 2 ||
          failed.sessions?.length !== 1 || failed.sessions[0].role !== "decision") return yield* blocked()
      requestId = "efp-repair-" + createHash("sha256").update(requestId + ":" + first.runId).digest("hex")
    }
    const child = yield* runs.start({
      repoId: run.repoId, task: run.task, expectedBaseRevision: run.baseRevision, retryOf: runId, requestId,
    }, repair).pipe(Effect.mapError(startFailure))
    const saved = yield* store.repair(run.repoId, child.runId).pipe(Effect.mapError(startFailure))
    if (saved?.reason !== repair.reason || saved.headSha !== repair.headSha || saved.pullNumber !== repair.pullNumber)
      return yield* Effect.fail<WorkflowFailure>({ code: "request-conflict" })
    return Response.json(child, { headers: localHeaders })
  })
}
