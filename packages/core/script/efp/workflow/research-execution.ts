import {
  WorkflowResearchDecision,
  WorkflowResearchResult,
  type WorkflowResearchReceipt,
  type WorkflowRoutingSelection,
} from "@opencode/schema/efp-routing"
import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import { TextBoundary } from "@opencode/util/text-boundary"
import { Clock, Effect, Result, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { ProviderObservation } from "./provider-observation"
import { ResearchProviderOutput } from "./research-provider"
import { ResearchRoles } from "./research-roles"
import { interruptResearch } from "./research-store"
import { isBareResearchRequest } from "./routing-policy"
import { RoutingService } from "./routing-service"
import { RunService, WorkflowRunError } from "./run-service"
import { RunStore, RunCommandError } from "./run-store"

const decodeDecision = Schema.decodeUnknownEffect(WorkflowResearchDecision, { onExcessProperty: "error" })
const decodeResult = Schema.decodeUnknownEffect(WorkflowResearchResult, { onExcessProperty: "error" })
const roleTimeout = "5 seconds"
const invalidResponse = { code: "invalid-role-response" } as const
const timedOut = { code: "provider-timeout" } as const
const defaultSelection = { mode: "auto", effort: "standard" } as const
/** Binds execution to the explicitly configured provider connection or fixture. */
export type ResearchExecutionConfig =
  | { mode: "fixture" }
  | { mode: "live"; provider: string; connectionId: string; confirmationId: string }

/** Allows a replay only when its explicit selection matches the saved route. */
function matchesSelection(receipt: WorkflowResearchReceipt, selection?: WorkflowRoutingSelection) {
  if (!selection) return true
  const saved = receipt.plan.selection ?? defaultSelection
  if (selection.mode === "auto") return saved.mode === "auto" && saved.effort === selection.effort
  return (
    saved.mode === "manual" &&
    saved.model.providerId === selection.model.providerId &&
    saved.model.modelId === selection.model.modelId &&
    saved.reasoning === selection.reasoning
  )
}

/** Allows a role to start only against the Git identity and HEAD admitted for its run. */
const assertResearchRevision = Effect.fnUntraced(function* (run: WorkflowRun) {
  const runs = yield* RunService
  const repository = yield* runs.repository()
  if (repository.repoId !== run.repoId) return yield* new WorkflowRunError({ code: "repo-not-available" })
  if (repository.baseRevision !== run.baseRevision)
    return yield* new WorkflowRunError({ code: "revision-changed", currentRevision: repository.baseRevision })
})

/** Reserves the selected plan or claims one answered clarification from that plan. */
const claimResearch = Effect.fn("EFP.claimResearch")(function* (
  run: WorkflowRun,
  now: number,
  selection?: WorkflowRoutingSelection,
  config: ResearchExecutionConfig = { mode: "fixture" },
) {
  const store = yield* RunStore
  const previous = yield* store.research.get(run.runId)
  if (previous && !matchesSelection(previous, selection))
    return yield* new RunCommandError({ code: "request-conflict" })
  if (previous?.status === "awaiting-input" && previous.checkpointId && run.status === "accepted") {
    if (previous.mode !== config.mode || (config.mode === "live" && previous.plan.connectionId !== config.connectionId))
      return yield* new RunCommandError({ code: "request-conflict" })
    yield* assertResearchRevision(run)
    const resumed = yield* store.research.claimAnswer(run.repoId, run.runId)
    return { fresh: resumed.answer !== undefined, receipt: resumed.receipt, answer: resumed.answer }
  }
  if (previous) return { fresh: false, receipt: previous, answer: undefined }
  if (run.status !== "accepted") return yield* new RunCommandError({ code: "invalid-transition" })

  const routing = yield* RoutingService
  const route = yield* routing.preview({ task: run.task, selection: selection ?? defaultSelection })
  if (route.kind !== "planned" || route.intent !== "research")
    return yield* new RunCommandError({ code: "invalid-transition" })
  const decision = route.steps.find((step) => step.role === "decision")?.model ?? null
  const researcher = route.steps.find((step) => step.role === "researcher")?.model
  if (!researcher) return yield* new RunCommandError({ code: "invalid-transition" })
  if (
    config.mode === "live" &&
    (researcher.providerId !== config.provider || (decision && decision.providerId !== config.provider))
  )
    return yield* new RunCommandError({ code: "invalid-transition" })
  yield* assertResearchRevision(run)

  const reserved = yield* store.research.reserve(run.repoId, {
    runId: run.runId,
    baseRevision: run.baseRevision,
    mode: config.mode,
    plan: {
      profileVersion: route.profileVersion,
      decision,
      researcher,
      ...(selection && { selection }),
      ...(config.mode === "live" ? { connectionId: config.connectionId } : {}),
    },
    status: "running",
    decision: decision ? "running" : "skipped",
    researcher: "pending",
    startedAt: now,
    finishedAt: null,
    question: null,
    result: null,
    failure: null,
  })
  if (!matchesSelection(reserved.receipt, selection)) return yield* new RunCommandError({ code: "request-conflict" })
  return { ...reserved, answer: undefined }
})

/** Runs the reserved roles and passes only the brief or the confirmed answer to Researcher. */
export const runResearch = Effect.fn("EFP.runResearch")(function* (
  run: WorkflowRun,
  selection?: WorkflowRoutingSelection,
  config: ResearchExecutionConfig = { mode: "fixture" },
) {
  const store = yield* RunStore
  const roles = yield* ResearchRoles
  const observations = yield* ProviderObservation
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const claim = yield* claimResearch(run, now, selection, config)
      let receipt = claim.receipt
      if (!claim.fresh) return receipt

      /** Keeps each state update consistent if the request disconnects. */
      const persist = Effect.fnUntraced(function* (update: Partial<WorkflowResearchReceipt>) {
        receipt = yield* store.research.save({ ...receipt, ...update })
        return receipt
      }, Effect.uninterruptible)

      const finish = Effect.fnUntraced(function* (update: Partial<WorkflowResearchReceipt>) {
        return yield* persist({ ...update, finishedAt: yield* Clock.currentTimeMillis })
      })

      /** Persists the hitl checkpoint before releasing the active execution. */
      const ask = Effect.fnUntraced(function* (question: string) {
        receipt = yield* store.research.ask(run.repoId, run.runId, question, receipt.usage)
        return receipt
      }, Effect.uninterruptible)

      /** Copies provider-measured usage into the next durable transition. */
      const collect = (role: "decision" | "researcher", reply: unknown) => {
        if (!(reply instanceof ResearchProviderOutput)) return reply
        if (reply.usage) receipt = { ...receipt, usage: { ...receipt.usage, [role]: reply.usage } }
        return reply.output
      }

      const deadline = config.mode === "live" ? "12 seconds" : roleTimeout

      /** Reports safe role metadata while preserving the original outcome and cancellation. */
      const observed = Effect.fnUntraced(function* <A, E extends { readonly code: string }>(
        role: "decision" | "researcher",
        model: NonNullable<WorkflowResearchReceipt["plan"]["decision"]>,
        operation: Effect.Effect<A, E>,
      ) {
        if (config.mode === "fixture") return yield* Effect.result(operation)
        const startedAt = yield* Clock.currentTimeMillis
        const attemptId = randomUUID()
        const record = Effect.fnUntraced(function* (failure: string | null, interrupted = false) {
          yield* observations.record(
            {
              attemptId,
              provider: model.providerId,
              model: model.modelId,
              startedAt,
              finishedAt: yield* Clock.currentTimeMillis,
              status: interrupted ? "unknown" : failure ? "failed" : "succeeded",
              usage: receipt.usage?.[role] ?? null,
              failure:
                failure === "provider-timeout" ||
                failure === "provider-rate-limit" ||
                failure === "provider-reasoning-unsupported" ||
                failure === "provider-unavailable"
                  ? failure
                  : failure
                    ? "provider-invalid-response"
                    : null,
            },
            run.runId,
            role,
          )
        })
        return yield* Effect.result(operation).pipe(
          Effect.tap((result) => record(Result.isFailure(result) ? result.failure.code : null)),
          Effect.onInterrupt(() => record("provider-unavailable", true)),
        )
      })

      const execute = Effect.gen(function* () {
        // Keep the subject and question available when the answer is only a word or a phrase.
        let brief =
          claim.answer === undefined
            ? undefined
            : JSON.stringify({
                task: TextBoundary.head(run.task, 600),
                question: receipt.question,
                answer: TextBoundary.head(claim.answer, 1000),
              })
        const decision = receipt.plan.decision
        const selected = receipt.plan.selection
        const parameters = selected?.mode === "manual" && selected.reasoning ? { reasoning: selected.reasoning } : {}
        if (brief === undefined && decision) {
          const planned = yield* observed(
            "decision",
            decision,
            roles.decide({ model: decision, task: run.task, ...parameters }).pipe(
              Effect.map((reply) => collect("decision", reply)),
              Effect.flatMap((output) => decodeDecision(output).pipe(Effect.mapError(() => invalidResponse))),
              Effect.timeoutOrElse({ duration: deadline, orElse: () => Effect.fail(timedOut) }),
            ),
          )
          if (Result.isFailure(planned))
            return yield* finish({
              status: "failed",
              failure: planned.failure.code,
              decision: "failed",
              researcher: "skipped",
            })
          if (planned.success.kind === "needs-input") return yield* ask(planned.success.question)

          const ready = yield* persist({ decision: "succeeded", researcher: "running" })
          if (ready.status !== "running") return ready
          brief = planned.success.brief
        }
        if (brief === undefined) {
          if (isBareResearchRequest(run.task)) return yield* ask("Какую тему нужно исследовать?")
          const ready = yield* persist({ researcher: "running" })
          if (ready.status !== "running") return ready
          brief = TextBoundary.head(run.task, 1000)
        }

        const result = yield* observed(
          "researcher",
          receipt.plan.researcher,
          roles.research({ model: receipt.plan.researcher, brief, ...parameters }).pipe(
            Effect.map((reply) => collect("researcher", reply)),
            Effect.flatMap((output) => decodeResult(output).pipe(Effect.mapError(() => invalidResponse))),
            Effect.timeoutOrElse({ duration: deadline, orElse: () => Effect.fail(timedOut) }),
          ),
        )
        if (Result.isFailure(result))
          return yield* finish({ status: "failed", researcher: "failed", failure: result.failure.code })
        return yield* finish({ status: "succeeded", researcher: "succeeded", result: result.success })
      })

      /** Interrupts the role when another reader or operator closes the active receipt. */
      const waitForStop = Effect.gen(function* () {
        while (true) {
          const saved = yield* store.research.get(run.runId)
          if (saved?.status === "interrupted") return saved
          yield* Effect.sleep("50 millis")
        }
      })

      const latest = yield* store.research.get(run.runId)
      if (latest?.status !== "running") return latest ?? receipt
      return yield* restore(Effect.raceFirst(execute, waitForStop)).pipe(
        Effect.onInterrupt(() => {
          if (receipt.status !== "running") return Effect.void
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => persist(interruptResearch(receipt, now, "interrupted"))),
            Effect.ignore,
          )
        }),
      )
    }),
  )
})
