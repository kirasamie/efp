import { createHash } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import { Context, Effect, Layer, Schema } from "effect"
import { WorkflowGithubPrRequest } from "@opencode/schema/efp-github"
import { StartWorkflow, WorkflowRepository, WorkflowRun, WorkflowRunId } from "@opencode/schema/efp-workflow"
import { WorkflowBudgetFailure } from "@opencode/schema/efp-workflow-budget"
import {
  CodeBatch, CodeEffort, CodeReceipt, type CodeRepair, ModelSelection, completeCodeSessions, maxCodeReviewDiffBytes, validCodeAssignments,
} from "./workflow/code-receipt"
import { reservedWorkflowBranch } from "./workflow/git-workspace"

const runIdPattern = /^[0-9a-z-]{1,80}$/i
const branchPattern = /^feature\/workflow_[0-9a-f]{64}$/
const strict = { onExcessProperty: "error" } as const
const maxInput = 64 * 1024
const maxResponse = 2 * 1024 * 1024

/** The local operator supplies a closed file scope. Only the server chooses verification commands. */
const Task = Schema.Struct({
  requestId: StartWorkflow.fields.requestId,
  expectedBaseRevision: StartWorkflow.fields.expectedBaseRevision,
  task: StartWorkflow.fields.task,
  batch: CodeBatch.check(Schema.makeFilter(({ edit, create }) => edit.length + create.length > 0)),
  effort: Schema.optionalKey(CodeEffort),
  models: Schema.optionalKey(ModelSelection),
  repair: Schema.optionalKey(Schema.Boolean),
  repairReview: Schema.optionalKey(WorkflowRunId.check(Schema.isPattern(runIdPattern))),
  retryFailedPlan: Schema.optionalKey(WorkflowRunId.check(Schema.isPattern(runIdPattern))),
  repairCi: Schema.optionalKey(Schema.Struct({
    runId: WorkflowRunId.check(Schema.isPattern(runIdPattern)),
    ...WorkflowGithubPrRequest.fields,
  })),
}).check(Schema.makeFilter((input) =>
  !input.requestId.startsWith("efp-repair-") && (!input.repair || (input.effort ?? "standard") === "standard") &&
    (!(input.repairCi || input.repairReview) || input.repair === true) && !(input.repairCi && input.repairReview) &&
    (!input.retryFailedPlan || !!input.repairReview),
))
type Task = typeof Task.Type

const decodeTask = Schema.decodeUnknownEffect(Schema.fromJsonString(Task), strict)
const decodeRepo = Schema.decodeUnknownEffect(WorkflowRepository, strict)
const decodeRun = Schema.decodeUnknownEffect(WorkflowRun, strict)
// Pending responses may also carry catalog hints, which are not evidence of an execution.
const decodeReceipt = Schema.decodeUnknownEffect(CodeReceipt)
const isBudgetFailure = Schema.is(WorkflowBudgetFailure)

type Failure = "invalid-input" | "invalid-config" | "repository-mismatch" | "run-mismatch" | "scope-mismatch" |
  "invalid-response" | "http-rejected" | "transport-failed" | "unknown-result" | "deadline" | "paused" |
  "execution-failed" | "unverified-diff" | "tests-unavailable" | "tests-failed" | "audit-failed" | "repair-required" |
  WorkflowBudgetFailure
type Progress = { runId: string; branch: string; phase: string; files?: number; workers?: number; checks?: number;
  budget?: Omit<NonNullable<CodeReceipt["budget"]>, "quoteId">; failure?: WorkflowBudgetFailure }

/** The CLI has no generic remote client, command execution or approval capability. */
export class WorkflowTaskClient extends Context.Service<WorkflowTaskClient, {
  readonly request: (path: string, body?: object) => Effect.Effect<unknown, Failure>
  readonly report: (progress: Progress) => void
}>()("efp/workflow/WorkflowTaskClient") {}

const invalidResponse = () => "invalid-response" as const
const roles = ["decision", "developer", "reviewer"] as const
const samePaths = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((path, i) => path === right[i])

/** Every poll, including a replay, must refer to the same explicit scope and admitted attempt. */
function matches(input: Task, run: WorkflowRun, receipt: CodeReceipt, reason?: CodeRepair["reason"]) {
  if (receipt.repair?.reason !== reason || (reason === "ci" && (
    receipt.repair?.pullNumber !== input.repairCi?.pullNumber || receipt.repair?.headSha !== input.repairCi?.headSha
  ))) return false
  if (receipt.status === "pending") {
    if (receipt.attemptId || receipt.changedPaths.length || receipt.audit || receipt.verification) return false
    // A linked child already has a pinned batch and model route before its first billable command.
    if (!reason) return !receipt.batch && !receipt.models && !receipt.effort
  } else if (receipt.profile !== "opencode-v2" || receipt.attemptId !== run.runId ||
      receipt.taskId !== (run.retryOf ?? run.runId) || receipt.revision !== run.baseRevision) return false
  return receipt.effort === (input.effort ?? "standard") && !!receipt.batch &&
    samePaths(input.batch.edit, receipt.batch.edit) && samePaths(input.batch.create, receipt.batch.create) &&
    !!receipt.models && roles.every((role) => !input.models?.[role] || input.models[role] === receipt.models?.[role])
}

/** A terminal status alone cannot authorize testing, audit or a successful handoff. */
function checkedPatch(run: WorkflowRun, item: CodeReceipt) {
  const count = item.subtasks?.length
  return item.status === "succeeded" && !item.failure && item.check === "passed" && item.review === "accepted" &&
    item.branch === run.branch && !!item.diff && Buffer.byteLength(item.diff) <= maxCodeReviewDiffBytes &&
    !!item.batch && !!item.subtasks && validCodeAssignments(item.batch, item.subtasks, item.changedPaths) &&
    !!count && completeCodeSessions(item.sessions, count, item.repair?.reusePlan) &&
    item.completedSteps === count + (item.repair?.reusePlan ? 2 : 3) && !!item.criteria?.length
}

type Next = { action: "start" | "test" | "audit" } | { wait: string } |
  { repair: "review" | "test" | "audit" } | { failure: Failure } | { done: true }

/** Only definitive rejections permit one repair. Interrupted or ambiguous results stay blocked. */
function next(run: WorkflowRun, item: CodeReceipt): Next {
  if (item.status === "pending") return { action: "start" }
  if (item.status === "running") return { wait: item.phase ?? "running" }
  if (item.status === "paused") return { failure: "paused" }
  if (item.status === "failed")
    return item.failure === "review-rejected" ? { repair: "review" } : { failure: "execution-failed" }
  if (!checkedPatch(run, item)) return { failure: "unverified-diff" }
  const { verification, audit } = item
  if (!verification)
    return item.verificationConfigured && !audit ? { action: "test" } : { failure: "tests-unavailable" }
  if (verification.status === "failed")
    return verification.failure === "test-failed" ? { repair: "test" } : { failure: "tests-failed" }
  if (verification.status !== "passed") return { wait: "testing" }
  if (!verification.finishedAt || verification.failure || !verification.commands.length ||
      verification.commands.some((check) => check.status !== "passed" || check.exitCode !== 0 || !check.finishedAt))
    return { failure: "tests-failed" }
  if (!audit) return { action: "audit" }
  if (audit.status === "running") return { wait: "auditing" }
  if (audit.status === "rejected") return { repair: "audit" }
  if (audit.status !== "accepted" || audit.failure || !audit.comment?.trim() || !audit.attempted ||
      audit.startedAt < verification.finishedAt || !audit.sessionId || !audit.messageId || !audit.stepId ||
      audit.messageId === audit.stepId || item.sessions?.some((session) => session.sessionId === audit.sessionId))
    return { failure: "audit-failed" }
  return { done: true }
}

type RepairPin = { reason: CodeRepair["reason"]; route: Pick<CodeReceipt, "models" | "roleProviders"> }

/** Submit each state-changing command at most once per attempt. All waiting uses read-only requests. */
const execute = Effect.fnUntraced(function* (input: Task, run: WorkflowRun & { branch: string }, repair?: RepairPin) {
  const api = yield* WorkflowTaskClient
  const path = "/runs/" + run.runId + "/code-execution"
  const inspectOnly = !!(input.repairCi || input.repairReview) && !repair
  let route = repair?.route
  const sent = new Set<string>()
  let last: string | undefined
  let body: object | undefined
  const report = (phase: string, extra?: Pick<Progress, "files" | "workers" | "checks">) => {
    if (phase === last) return
    last = phase
    api.report({ runId: run.runId, branch: run.branch, phase, ...extra })
  }
  report(inspectOnly ? input.repairReview ? "checking-review-parent" : "checking-ci-parent" : "admitted")
  while (true) {
    const item = yield* decodeReceipt(yield* api.request(path, body)).pipe(Effect.mapError(invalidResponse))
    if (!matches(input, run, item, repair?.reason)) return yield* Effect.fail("scope-mismatch" as const)
    if (item.models) {
      const current = { models: item.models, roleProviders: item.roleProviders }
      if (route && roles.some((role) => route?.models?.[role] !== current.models[role] ||
          route?.roleProviders?.[role] !== current.roleProviders?.[role])) return yield* Effect.fail("scope-mismatch" as const)
      route = current
    }
    // A replay can start mid-run. Earlier stages are already spent even if a stale poll later regresses.
    if (item.status !== "pending") sent.add("start")
    if (item.verification) sent.add("test")
    if (item.audit) sent.add("audit")
    const step = next(run, item)
    if (inspectOnly) {
      if (input.repairReview) {
        if (!checkedPatch(run, item) || item.humanReview?.decision !== "request-changes" || !item.humanReview.comment)
          return yield* Effect.fail("run-mismatch" as const)
        return { reason: "operator" as const, route: { models: item.models, roleProviders: item.roleProviders } }
      }
      if (!("done" in step) || item.humanReview?.decision !== "accept")
        return yield* Effect.fail("run-mismatch" as const)
      return { reason: "ci" as const, route: { models: item.models, roleProviders: item.roleProviders } }
    }
    if (item.humanReview?.decision === "request-changes") return yield* Effect.fail("repair-required" as const)
    const failure = [item.failure, item.audit?.failure].find(isBudgetFailure)
    if (item.status === "pending" && item.budget) {
      const { quoteId: _, ...budget } = item.budget
      api.report({ runId: run.runId, branch: run.branch, phase: "estimate", budget, ...(failure && { failure }) })
    }
    if (failure) return yield* Effect.fail(failure)
    if ("failure" in step) return yield* Effect.fail(step.failure)
    if ("done" in step) {
      report("verified", { files: item.changedPaths.length, workers: item.subtasks?.length, checks: item.verification?.commands.length })
      return
    }
    if ("repair" in step) {
      report(step.repair + "-rejected")
      return { reason: step.repair, route: { models: item.models, roleProviders: item.roleProviders } }
    }
    if ("wait" in step) {
      report(step.wait)
      body = undefined
      yield* Effect.sleep("1 second")
      continue
    }
    if (step.action === "start" && (item.budgetRequired || item.budget || sent.has("estimate"))) {
      if (!item.budgetRequired || item.failure || sent.has("start")) return yield* Effect.fail("execution-failed" as const)
      const options = { batch: input.batch, effort: input.effort ?? "standard", models: input.models }
      if (!sent.has("estimate")) {
        sent.add("estimate")
        body = { action: "estimate", ...options }
        continue
      }
      // The CLI task explicitly authorized this scope. Never confirm a changed second estimate.
      if (!item.budget?.quoteId) return yield* Effect.fail("unknown-result" as const)
      sent.add("start")
      report("start")
      body = { action: "start", ...options, quoteId: item.budget.quoteId }
      continue
    }
    if (sent.has(step.action)) return yield* Effect.fail("unknown-result" as const)
    sent.add(step.action)
    report(step.action)
    body = step.action === "start"
      ? { action: "start", batch: input.batch, effort: input.effort ?? "standard", models: input.models }
      : { action: step.action }
  }
})

/** Admit once or inspect an existing CI parent. Only the original parent may request a single linked child. */
export const runWorkflowTask = Effect.fnUntraced(function* (json: string, repoId: string) {
  if (Buffer.byteLength(json) > maxInput) return yield* Effect.fail("invalid-input" as const)
  const input = yield* decodeTask(json).pipe(Effect.mapError(() => "invalid-input" as const))
  const api = yield* WorkflowTaskClient
  const repo = yield* decodeRepo(yield* api.request("/repository")).pipe(Effect.mapError(invalidResponse))
  if (repo.repoId !== repoId || repo.branch !== "develop" || repo.baseRevision !== input.expectedBaseRevision)
    return yield* Effect.fail("repository-mismatch" as const)
  const admission = { repoId, requestId: input.requestId, expectedBaseRevision: input.expectedBaseRevision, task: input.task }
  const expected = reservedWorkflowBranch({ ...admission, baseRevision: repo.baseRevision })
  const load = Effect.fnUntraced(function* (path: string, body?: object) {
    const run = yield* decodeRun(yield* api.request(path, body)).pipe(Effect.mapError(invalidResponse))
    if (!runIdPattern.test(run.runId) || !run.branch || !branchPattern.test(run.branch) ||
        run.repoId !== repoId || run.baseRevision !== repo.baseRevision || run.task !== input.task || run.status !== "accepted")
      return yield* Effect.fail("run-mismatch" as const)
    return { ...run, branch: run.branch }
  })
  const id = input.repairCi?.runId ?? input.repairReview ?? (yield* load("/runs", admission)).runId
  // Admission replays return accepted even if the run has since stopped. Check current state independently.
  const parent = yield* load("/runs/" + id)
  if (parent.runId !== id || parent.retryOf !== undefined || parent.branch !== expected)
    return yield* Effect.fail("run-mismatch" as const)
  const repair = yield* execute(input, parent)
  if (!repair) return
  if (!input.repair) return yield* Effect.fail("repair-required" as const)
  const body = input.repairCi
    ? { reason: "ci", pullNumber: input.repairCi.pullNumber, headSha: input.repairCi.headSha }
    : { reason: repair.reason, ...(input.retryFailedPlan && { retryFailedPlan: input.retryFailedPlan }) }
  const retry = yield* load("/runs/" + id + "/repair", body)
  if (retry.retryOf !== id || retry.runId === id || retry.branch === expected)
    return yield* Effect.fail("run-mismatch" as const)
  const child = yield* load("/runs/" + retry.runId)
  if (child.runId !== retry.runId || child.retryOf !== id || child.branch !== retry.branch)
    return yield* Effect.fail("run-mismatch" as const)
  if (yield* execute(input, child, repair)) return yield* Effect.fail("repair-required" as const)
})

/** Reject redirects and oversized responses without forwarding server messages or raw payloads to stdout. */
async function readReply(response: Response) {
  if (!response.ok || !response.body || response.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    await response.body?.cancel()
    throw new Error("http-rejected")
  }
  const bytes: Uint8Array[] = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > maxResponse) throw new Error("invalid-response")
    bytes.push(chunk)
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes))) as unknown
}

/** The server origin is fixed to numeric loopback. Web origin is only a local admission header. */
function localClient(port: number, origin: string) {
  return Layer.succeed(WorkflowTaskClient, WorkflowTaskClient.of({
    request: (path, body) => Effect.tryPromise({
      try: (signal) => fetch("http://127.0.0.1:" + port + "/api/efp" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "x-efp-client": "workflow", "content-type": "application/json", origin },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error", credentials: "omit", signal,
      }).then(readReply),
      catch: (error): Failure => error instanceof Error && error.message === "http-rejected"
        ? "http-rejected" : body === undefined ? "transport-failed" : "unknown-result",
    }).pipe(Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () => Effect.fail(body === undefined ? "transport-failed" as const : "unknown-result" as const),
    })),
    report: (event) => console.log(JSON.stringify(event)),
  }))
}

/** Read one bounded local JSON file and pin the server to the operator's canonical checkout. */
const main = Effect.gen(function* () {
  const args = Bun.argv.slice(2)
  const port = Number(process.env.EFP_WORKFLOW_PORT ?? 4318)
  const origin = process.env.EFP_WORKFLOW_WEB_ORIGIN ?? "http://127.0.0.1:4176"
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/.test(origin))
    return yield* Effect.fail("invalid-config" as const)
  if (args.length !== 1 || !args[0] || /^(?:\\\\|\/\/)/.test(args[0]))
    return yield* Effect.fail("invalid-input" as const)
  const input = yield* Effect.tryPromise({
    try: async () => {
      const file = await lstat(args[0])
      if (!file.isFile() || !file.size || file.size > maxInput) throw new Error("invalid-input")
      const bytes = await Bun.file(args[0]).slice(0, maxInput + 1).arrayBuffer()
      const root = await realpath(process.env.EFP_WORKFLOW_REPO ?? process.cwd())
      return { json: new TextDecoder("utf-8", { fatal: true }).decode(bytes), repoId: createHash("sha256").update(root).digest("hex") }
    },
    catch: () => "invalid-input" as const,
  })
  yield* runWorkflowTask(input.json, input.repoId).pipe(
    Effect.provide(localClient(port, origin)),
    Effect.timeoutOrElse({ duration: "30 minutes", orElse: () => Effect.fail("deadline" as const) }),
  )
})

if (import.meta.main) {
  const block = (code: Failure) => {
    console.error(JSON.stringify({ phase: "blocked", code }))
    process.exitCode = 1
  }
  await Effect.runPromise(main.pipe(Effect.catch((failure) => Effect.sync(() => block(failure)))))
    .catch(() => block("invalid-response"))
}
