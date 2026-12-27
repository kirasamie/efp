import { Cause, Effect, Exit, Fiber, Redacted, Schema, type Scope } from "effect"
import type { CodeRuntime } from "./code-runtime"
import { WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { CodeBatch, CodeEffort, CodeHumanReviewInput, CodeModels, CodeRetest, ModelSelection, type CodeAudit, type CodeReceipt, type ManualModels } from "./code-receipt"
import { exposesCodeKey, type CodeConnections } from "./code-connections"
import { auditCodeExecution } from "./code-audit"
import { RoutingService } from "./routing-service"
import { runCodeExecution } from "./code-execution"
import { verifyCodeExecution } from "./code-verification"
import type { CodeVerificationConfig } from "./code-verification-config"
import { redactCodeVerificationOutput } from "./code-verification-process"
import { verifySavedCodeWorkspace } from "./code-workspace"
import { resolvedCodeTask } from "./routing-policy"
import { replacementRoute, replacementTarget, resolveCodeRoute, savedRoute } from "./code-provider"
import { isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import type { ProviderTextConfig, ProviderTextConnection, ProviderTextOptions } from "./provider-text"
import { RunService, startFailure } from "./run-service"
import { RunStore } from "./run-store"

const decodeRun = Schema.decodeUnknownEffect(WorkflowRunId)
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
/** Keep stop, command verification and human decisions separate from permission to start a new attempt. */
const decodeCodeAction = Schema.decodeUnknownEffect(
  Schema.Union([
    Schema.Struct({ action: Schema.Literals(["test", "stop", "pause", "resume", "audit"]) }),
    Schema.Struct({
      action: Schema.Literal("start"), models: Schema.optionalKey(ModelSelection),
      effort: Schema.optionalKey(CodeEffort), batch: Schema.optionalKey(CodeBatch),
    }),
    Schema.Struct({ action: Schema.Literal("suggest") }),
    Schema.Struct({ action: Schema.Literal("replace"), model: CodeModels.fields.developer }),
    CodeHumanReviewInput,
    CodeRetest,
  ]),
  { onExcessProperty: "error" },
)
const pending: CodeReceipt = { status: "pending", changedPaths: [] }

/** Authorizes code execution separately from admission to the local Git workflow. */
export function codeExecutionHttp(
  request: Request,
  rawId: string,
  options: {
    readonly webOrigin: string
    readonly repoRoot?: string
    readonly providerConfig?: ProviderTextConfig
    readonly codeProvider?: ProviderTextConnection
    readonly codeConnections?: CodeConnections
    readonly manualModels?: ManualModels
    readonly providerOptions?: ProviderTextOptions
    readonly executionScope: Scope.Scope
    readonly activeCode: Map<string, Fiber.Fiber<void>>
    readonly verificationConfig: CodeVerificationConfig
  },
): Effect.Effect<Response, WorkflowFailure, RunService | RunStore | CodeRuntime | RoutingService> {
  const start = request.method === "POST"
  if (!start && request.method !== "GET")
    return Effect.succeed(new Response(null, { status: 405, headers: { Allow: "GET, POST" } }))
  if (!isWorkflowClient(request) || (start && request.headers.get("origin") !== options.webOrigin))
    return Effect.fail({ code: "invalid-origin" })
  if (new URL(request.url).searchParams.size || (start && !isJsonRequest(request)))
    return Effect.fail({ code: "invalid-input" })

  const source = options.providerConfig ?? options.codeProvider
  const connections = options.codeConnections
  const keys = [options.providerConfig, options.codeProvider, connections?.developer, connections?.reviewer]
    .flatMap((config) => config ? [Redacted.value(config.key)] : [])
  const allowed = source ? (options.manualModels ?? []).filter(({ id, label }) =>
    !exposesCodeKey(id, keys) && !exposesCodeKey(label, keys)) : []
  const receiptResponse = ({ connectionId: _, responseFormat: _format, manual: _manual, ...receipt }: CodeReceipt,
    effortAvailable = false, recovery?: { role: keyof ModelSelection; previous: string; model?: string; unavailable?: boolean }) =>
    Response.json({
      ...receipt,
      ...(recovery && { recovery }),
      ...(effortAvailable && { effortAvailable }),
      ...(receipt.status === "pending" && !receipt.repair && allowed.length && { manualModels: allowed }),
      ...(receipt.status === "succeeded" && receipt.diff && { verificationConfigured: options.verificationConfig.state === "configured" }),
    }, { headers: localHeaders })
  return Effect.gen(function* () {
    const runId = yield* decodeRun(rawId).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))
    // Only the exact empty JSON object retains the existing start behavior.
    const body = start ? yield* readJsonBody(request) : {}
    const input = isJsonObject(body) && Object.keys(body).length === 0
      ? undefined
      : yield* decodeCodeAction(body).pipe(Effect.mapError(() => ({ code: "invalid-input" }) as const))

    if (input && "decision" in input && input.comment && exposesCodeKey(input.comment, keys))
      return yield* Effect.fail<WorkflowFailure>({ code: "invalid-input" })
    if (input && "action" in input && input.action === "start" && input.batch &&
        [...input.batch.edit, ...input.batch.create].some((path) => exposesCodeKey(path, keys)))
      return yield* Effect.fail<WorkflowFailure>({ code: "invalid-input" })
    const runs = yield* RunService
    const store = yield* RunStore
    const run = yield* runs.get(runId).pipe(Effect.mapError(startFailure))
    const previous = yield* store.code.get(runId).pipe(Effect.mapError(startFailure))
    if (input && "action" in input && (input.action === "pause" || (input.action === "stop" && previous?.status === "paused"))) {
      return receiptResponse(yield* store.code.control(runId, input.action).pipe(Effect.mapError(startFailure)))
    }
    if (input && "action" in input && input.action === "stop") {
      if (!previous) return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
      if (previous.status !== "running") return receiptResponse(previous)
      const active = options.activeCode.get(runId)
      if (active) yield* Fiber.interrupt(active).pipe(Effect.uninterruptible)
      const stopped = yield* store.code.get(runId).pipe(Effect.mapError(startFailure))
      if (!stopped || stopped.status === "running") return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
      return receiptResponse(stopped)
    }
    if (input && "decision" in input) {
      // Replaying a recorded decision never needs a live checkout. A new approval must still match the tested patch.
      if (input.decision === "accept" && !previous?.humanReview) {
        const root = options.repoRoot
        if (!root || previous?.verification?.status !== "passed" ||
            (previous.profile === "opencode-v2" && previous.audit?.status !== "accepted"))
          return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
        yield* Effect.tryPromise({
          try: (signal) => verifySavedCodeWorkspace(root, run, previous, signal),
          catch: () => ({ code: "invalid-transition" }) as const,
        })
        const current = yield* runs.repository().pipe(Effect.mapError(startFailure))
        if (current.baseRevision !== run.baseRevision)
          return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
      }
      const reviewed = yield* store.code.review(run.repoId, runId, input).pipe(Effect.mapError(startFailure))
      return receiptResponse(reviewed)
    }
    if (input?.action === "test" || input?.action === "retest") {
      const retest = input.action === "retest" ? input : undefined
      if (previous?.verification && !retest) return receiptResponse(previous)
      const config = options.verificationConfig
      if (config.state === "invalid") return yield* Effect.fail<WorkflowFailure>({ code: "invalid-input" })
      if (config.state !== "configured") return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
      const repoRoot = options.repoRoot
      if (!repoRoot) return yield* Effect.fail<WorkflowFailure>({ code: "repo-not-available" })

      const secrets = [
        ...Object.entries(process.env)
          .filter(([name, value]) => /(?:token|secret|password|credential|api[_-]?key)$/i.test(name) && (value?.length ?? 0) >= 8)
          .flatMap(([, value]) => value ?? []),
        ...keys,
      ]
      const commands = config.commands.map((command, index) => {
        const label = redactCodeVerificationOutput(command.label, secrets)
        return { ...command, label: label === command.label ? label : "Проверка " + (index + 1) }
      })
      return yield* Effect.gen(function* () {
        const reserved = yield* store.code.beginVerification(run.repoId, runId, commands.map(({ label }) => label), retest).pipe(
          Effect.mapError(startFailure),
        )
        if (!reserved.fresh) return receiptResponse(reserved.receipt)

        yield* verifyCodeExecution(repoRoot, run, reserved.receipt, commands, secrets,
          (verification) => store.code.saveVerification(runId, verification),
        ).pipe(
          Effect.flatMap((verification) => store.code.saveVerification(runId, verification)),
          Effect.onInterrupt(() => store.code.interruptVerification(runId).pipe(Effect.ignore)),
          Effect.ignore,
          Effect.interruptible,
          Effect.forkIn(options.executionScope, { startImmediately: true }),
        )
        return receiptResponse(reserved.receipt)
      }).pipe(Effect.uninterruptible)
    }
    const resume = input?.action === "resume"
    const audit = input?.action === "audit"
    if (previous && !(resume && previous.status === "paused") && !(audit && !previous.audit)) return receiptResponse(previous)
    if ((resume || audit) && !previous) return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
    const context = yield* store.clarification(run.repoId, runId).pipe(Effect.mapError(startFailure))
    const feedback = run.retryOf && !previous ? yield* store.repair(run.repoId, runId).pipe(Effect.mapError(startFailure)) : undefined
    const parentCode = feedback && run.retryOf ? yield* store.code.get(run.retryOf).pipe(Effect.mapError(startFailure)) : undefined
    if (feedback) {
      if (!parentCode?.batch || !parentCode.models || parentCode.revision !== run.baseRevision || context?.checkpoint)
        return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
      if (!start) return receiptResponse({
        ...pending, repair: feedback, batch: parentCode.batch, models: parentCode.models,
        effort: parentCode.effort, roleProviders: parentCode.roleProviders,
      })
      if (input?.action !== "start" || (input.effort && input.effort !== parentCode.effort) ||
          (input.batch && JSON.stringify(input.batch) !== JSON.stringify(parentCode.batch)) ||
          (input.models && Object.entries(input.models).some(([role, id]) => id !== parentCode.manual?.[role as keyof ModelSelection])))
        return yield* Effect.fail<WorkflowFailure>({ code: "invalid-input" })
    }
    const answer = context?.checkpoint?.answer
    const research = answer ? yield* store.research.get(runId).pipe(Effect.mapError(startFailure)) : undefined
    const task = research?.checkpointId ? undefined : resolvedCodeTask(run.task, answer?.text)
    if (!task)
      return receiptResponse({ ...pending, status: "failed", failure: "unsupported-task" })
    const suggest = input?.action === "suggest"
    const replace = input?.action === "replace"
    const alternative = yield* Effect.gen(function* () {
      if (previous || connections || !run.retryOf || run.status !== "accepted" || options.providerConfig || !options.codeProvider ||
          (start && !suggest && !replace)) return
      const routing = yield* RoutingService
      if ((yield* routing.catalog()).status !== "unconfigured") return
      const parent = yield* store.code.get(run.retryOf).pipe(Effect.mapError(startFailure))
      const target = parent && replacementTarget(parent, options.codeProvider, allowed)
      if (!target) return
      const offer = suggest || replace
        ? yield* replacementRoute(target, options.codeProvider, allowed, options.providerOptions)
        : undefined
      return { offer, hint: { role: target.role, previous: target.current } }
    })
    if (!start) {
      const routing = yield* RoutingService
      return receiptResponse(pending, (yield* routing.catalog()).status === "ready", alternative?.hint)
    }
    if (suggest) {
      if (!alternative) return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
      return receiptResponse(pending, false, alternative.offer?.suggestion ?? { ...alternative.hint, unavailable: true })
    }
    if (input?.action === "replace" && alternative?.offer?.suggestion.model !== input.model)
      return yield* Effect.fail<WorkflowFailure>({ code: "invalid-input" })
    if (run.status !== "accepted") return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })
    const repoRoot = options.repoRoot
    if (!repoRoot) return yield* Effect.fail<WorkflowFailure>({ code: "repo-not-available" })

    const manual = input?.action === "start" ? input.models : undefined
    if (manual && ((manual.developer && connections?.developer) || (manual.reviewer && connections?.reviewer) ||
        Object.values(manual).some((id) => !allowed.some((entry) => entry.id === id))))
      return yield* Effect.fail<WorkflowFailure>({ code: "invalid-input" })
    const pinned = previous ?? parentCode
    const saved = pinned && savedRoute(source, pinned, allowed, connections)
    if (audit && previous) {
      if (!saved) return yield* Effect.fail<WorkflowFailure>({ code: "provider-unconfigured" })
      return yield* Effect.gen(function* () {
        const reviewer = previous.roleProviders?.reviewer ?? saved.provider
        const reserved = yield* store.code.audit(run, reviewer).pipe(Effect.mapError(startFailure))
        if (!reserved.fresh || !reserved.receipt.audit) return receiptResponse(reserved.receipt)
        let last = reserved.receipt.audit
        const save = (update: CodeAudit) => store.code.audit(run, reviewer, update).pipe(
          Effect.tap(() => Effect.sync(() => { last = update })), Effect.asVoid,
        )
        yield* auditCodeExecution(repoRoot, { ...run, task }, reserved.receipt, saved, options.providerOptions, save, connections).pipe(
          Effect.onExit((exit) => save(Exit.isSuccess(exit) ? exit.value : {
            ...last, status: "failed", failure: "interrupted",
          }).pipe(Effect.ignore)),
          Effect.asVoid, Effect.interruptible, Effect.forkIn(options.executionScope, { startImmediately: true }),
        )
        return receiptResponse(reserved.receipt)
      }).pipe(Effect.uninterruptible)
    }
    // Both texts have passed resolvedCodeTask. Route by the actionable clarification, retain both in the prompt.
    const routingTask = answer?.text ?? run.task
    const resolved = replace ? alternative?.offer : pinned ? saved && pinned.models && pinned.connectionId ? {
      config: saved, route: {
        providerId: saved.provider, modelId: saved.model, models: pinned.models, connectionId: pinned.connectionId,
        manual: pinned.manual, responseFormat: pinned.responseFormat, effort: pinned.effort,
        roleProviders: pinned.roleProviders, batch: pinned.batch,
      },
    } : undefined : yield* resolveCodeRoute(routingTask, options.providerConfig, options.codeProvider, options.providerOptions,
      allowed, manual, input?.action === "start" ? input.effort : undefined, connections)
    if (!resolved) return yield* Effect.fail<WorkflowFailure>({ code: "provider-unconfigured" })
    const model = resolved.config
    return yield* Effect.gen(function* () {
      const route = input?.action === "start" && input.batch ? { ...resolved.route, batch: input.batch } : resolved.route
      const reservation = yield* store.code.begin(run, route, resume).pipe(
        Effect.mapError(startFailure),
      )
      if (!reservation.fresh) return receiptResponse(reservation.receipt)
      const startedAt = reservation.receipt.startedAt
      if (startedAt === undefined) return yield* Effect.fail<WorkflowFailure>({ code: "invalid-transition" })

      /** Saves the terminal state even if the initiating browser has closed. */
      const finish = (receipt: CodeReceipt) => store.code.finish(run, model.provider, receipt).pipe(
        Effect.mapError(startFailure), Effect.uninterruptible,
      )
      let retained: CodeReceipt | undefined
      const fiber = yield* runCodeExecution(repoRoot, { ...run, task }, reservation.receipt, model,
        (phase) => store.code.progress(run, model.provider, startedAt, phase), (ready) => { retained = ready },
        (entry) => store.code.checkpoint(runId, startedAt, entry), reservation.checkpoint, options.providerOptions,
        reservation.reservedBranch, connections).pipe(
        Effect.timeoutOrElse({
          duration: reservation.receipt.batch ? "8 minutes" : "5 minutes",
          orElse: () => Effect.succeed({ ...reservation.receipt, phase: undefined, status: "failed", failure: "execution-timeout" } satisfies CodeReceipt),
        }),
        Effect.onExit((exit) => finish(retained ?? (Exit.isSuccess(exit) ? exit.value : {
          ...reservation.receipt, phase: undefined, status: "failed",
          failure: Cause.hasInterrupts(exit.cause) ? "interrupted" : "opencode-unavailable",
        })).pipe(Effect.ignore)),
        Effect.asVoid,
        Effect.interruptible,
        Effect.forkIn(options.executionScope, { startImmediately: true }),
      )
      options.activeCode.set(runId, fiber)
      fiber.addObserver(() => options.activeCode.delete(runId))
      return receiptResponse(reservation.receipt)
    }).pipe(Effect.uninterruptible)
  })
}
