import { createHash } from "node:crypto"
import type { WorkflowRoutingCatalog } from "@opencode/schema/efp-routing"
import { WorkflowBudgetFailure, WorkflowModelPricing, type WorkflowCodeBudget } from "@opencode/schema/efp-workflow-budget"
import { Schema } from "effect"
import type { CodeReceipt, CodeSession } from "./code-receipt"
import type { ProviderTextResult } from "./provider-text"
import { codeOutputLimits } from "./routing-policy"

const Micros = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
/** A server-only grant for one exact generation, independent of the public estimate. */
const Slot = Schema.Struct({
  role: Schema.Literals(["decision", "developer", "reviewer", "audit"]),
  workerIndex: Schema.optionalKey(Schema.Natural),
  modelId: Schema.String,
  providerId: Schema.String,
  contextTokens: Schema.Natural,
  outputTokens: Schema.Natural,
  pricing: WorkflowModelPricing,
  choice: Schema.Literals(["manual", "auto", "connection", "fallback"]),
  ceilingMicros: Micros,
})
type Slot = typeof Slot.Type

/** Unsettled calls stay at the front of the queue, including after process death. */
export const CodeAllocation = Schema.Struct({
  currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)),
  limitMicros: Micros,
  profile: Schema.String,
  earlierMeasured: Micros,
  earlierCalculated: Micros,
  earlierRequests: Schema.Natural,
  earlierCalculatedRequests: Schema.Natural,
  measuredRequests: Schema.Natural,
  calculatedRequests: Schema.Natural,
  measured: Micros,
  calculated: Micros,
  pending: Schema.Boolean,
  blocked: Schema.optionalKey(WorkflowBudgetFailure),
  slots: Schema.Array(Slot).check(Schema.isMaxLength(8)),
})
export type CodeAllocation = typeof CodeAllocation.Type

/** Once sent, the only valid next transition is reconciliation of this exact request. */
export type CodeCharge =
  | { kind: "dispatch"; role: Slot["role"]; workerIndex?: number; outputTokens: number; bytes: number;
      providerId: string; modelId: string }
  | { kind: "settle"; usage: ProviderTextResult["usage"] }

/** Bind the confirmation to operator rates, model assignments, scope, revision and task balance. */
export interface CodeAdmission {
  readonly catalog: WorkflowRoutingCatalog
  readonly quoteId?: string
  readonly currencies: Partial<Record<CodeSession["role"], string>>
  readonly overrides: readonly string[]
  readonly task: string
}

/** Convert decimal units to integer millionths without rounding a reservation or debit down. */
function scaled(value: number, multiplier: number) {
  const [mantissa, exponent = "0"] = value.toString().split("e")
  const [whole, fraction = ""] = mantissa.split(".")
  const power = Number(exponent) - fraction.length
  const numerator = BigInt(whole + fraction) * BigInt(multiplier)
  const denominator = 10n ** BigInt(Math.max(0, -power))
  return Number((numerator * 10n ** BigInt(Math.max(0, power)) + denominator - 1n) / denominator)
}

/** Each published per-million rate is already in micro-units per token. Input includes cache once. */
function priced(rate: WorkflowModelPricing, input: number, output: number) {
  return scaled(rate.inputPerMillion, input) + scaled(rate.outputPerMillion, output)
}

/** Reserve the maximum possible execution before a single model can receive the task. */
function calls(item: CodeReceipt) {
  const explicit = item.batch ? item.batch.edit.length + item.batch.create.length : 0
  const workers = item.repair?.reusePlan ? item.subtasks?.length ?? 0 : item.batch ? Math.min(4, explicit || 4) : 1
  return [
    { role: "decision", outputTokens: explicit ? 768 : codeOutputLimits.decision },
    ...item.repair?.reusePlan ? [] : [{ role: "decision",
      outputTokens: item.batch ? codeOutputLimits.batchDecision : codeOutputLimits.decision } as const],
    ...Array.from({ length: workers }, (_, index) => ({
      role: "developer" as const, outputTokens: codeOutputLimits.developer, ...(item.batch && { workerIndex: index }),
    })),
    { role: "reviewer", outputTokens: item.batch ? codeOutputLimits.reviewer : 192 },
    { role: "audit", outputTokens: codeOutputLimits.reviewer },
  ] as const
}

/** Recompute the price ceiling from pinned provider/model pairs. Manual choices follow the same policy. */
function planCodeCalls(item: CodeReceipt, providerId: string, input: CodeAdmission) {
  const catalog = input.catalog
  const policy = catalog.taskBudget
  if (!policy || !item.models) return
  const slots: Slot[] = []
  for (const call of calls(item)) {
    const role = call.role === "audit" ? "reviewer" : call.role
    const provider = item.roleProviders?.[role] ?? providerId
    const id = item.models[role]
    const model = catalog.models.find((m) => m.providerId === provider && m.modelId === id)
    if (!model?.available || !model.pricing || model.pricing.currency !== policy.currency ||
        (input.currencies[role] && input.currencies[role] !== policy.currency) ||
        !model.contextTokens || !model.maxOutputTokens || model.maxOutputTokens < call.outputTokens ||
        model.contextTokens <= call.outputTokens) return
    const ceilingMicros = priced(model.pricing, model.contextTokens, call.outputTokens)
    const choice = item.manual?.[role] ? "manual" : input.overrides.includes(role) ? "connection"
      : item.substitutions?.includes(role) ? "fallback" : "auto"
    slots.push({ ...call, choice, modelId: id, providerId: provider, contextTokens: model.contextTokens, pricing: model.pricing, ceilingMicros })
  }
  const profile = digest([catalog.profileVersion, policy, item.connectionId, slots])
  return { profile, slots }
}

/** Hash only normalized server-owned fields. This digest is a stale-quote guard, never a credential. */
function digest(fields: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex")
}

/** Expose amounts and request ceilings without internal prices, credentials, or the private grant. */
export function codeBudgetSummary(grant: CodeAllocation, preview = false): WorkflowCodeBudget {
  const measuredMicros = grant.earlierMeasured + grant.measured
  const calculatedMicros = grant.earlierCalculated + grant.calculated
  const estimateMicros = grant.slots.reduce((sum, slot) => sum + slot.ceilingMicros, 0)
  const reservedMicros = preview ? 0 : estimateMicros
  return {
    currency: grant.currency, limitMicros: grant.limitMicros, measuredMicros, calculatedMicros, reservedMicros,
    measuredRequests: grant.earlierRequests + grant.measuredRequests,
    calculatedRequests: grant.earlierCalculatedRequests + grant.calculatedRequests,
    remainingMicros: Math.max(0, grant.limitMicros - measuredMicros - calculatedMicros - reservedMicros),
    uncertain: grant.pending, estimateMicros,
    requests: grant.slots.map(({ workerIndex: _index, ...slot }) => slot),
  }
}

type Preparation =
  | { kind: "ready"; allocation?: CodeAllocation }
  | { kind: "preview"; budget: WorkflowCodeBudget; failure?: WorkflowBudgetFailure }
  | { kind: "blocked"; failure: WorkflowBudgetFailure }

/** Check the whole lineage inside the SQLite admission transaction. A second active attempt must wait. */
export function prepareCodeBudget(
  item: CodeReceipt, providerId: string, input: CodeAdmission, family: readonly CodeReceipt[],
): Preparation {
  const policy = input.catalog.taskBudget
  if (input.catalog.status === "invalid") return { kind: "blocked", failure: "budget-profile" }
  if (!policy) {
    if (input.quoteId || item.allocation || family.some((previous) => previous.allocation))
      return { kind: "blocked", failure: "budget-profile" }
    return { kind: "ready" }
  }
  const plan = planCodeCalls(item, providerId, input)
  if (!plan) return { kind: "blocked", failure: "budget-pricing" }
  if (item.allocation) {
    if (plan.profile !== item.allocation.profile) return { kind: "blocked", failure: "budget-profile" }
    if (item.allocation.pending || item.allocation.blocked) return { kind: "blocked", failure: "budget-unknown" }
    return { kind: "ready", allocation: item.allocation }
  }
  if (item.completedSteps || item.usage?.totalAttempts) return { kind: "blocked", failure: "budget-history" }
  const limitMicros = scaled(policy.limit, 1_000_000)
  let earlierMeasured = 0
  let earlierCalculated = 0
  let earlierRequests = 0
  let earlierCalculatedRequests = 0
  for (const previous of family) {
    const grant = previous.allocation
    if (!grant || grant.currency !== policy.currency || grant.limitMicros !== limitMicros)
      return { kind: "blocked", failure: "budget-history" }
    if (previous.status === "running" || previous.status === "paused" || previous.audit?.status === "running" ||
        (grant.slots.length && !grant.pending && !(item.repair && previous.attemptId === item.taskId)))
      return { kind: "blocked", failure: "budget-busy" }
    if (grant.pending || grant.blocked) return { kind: "blocked", failure: "budget-unknown" }
    earlierMeasured += grant.measured
    earlierCalculated += grant.calculated
    earlierRequests += grant.measuredRequests
    earlierCalculatedRequests += grant.calculatedRequests
  }
  const allocation: CodeAllocation = {
    currency: policy.currency, limitMicros, earlierMeasured, earlierCalculated,
    earlierRequests, earlierCalculatedRequests, measuredRequests: 0, calculatedRequests: 0,
    measured: 0, calculated: 0, pending: false, ...plan,
  }
  const budget = codeBudgetSummary(allocation, true)
  if (budget.estimateMicros > budget.remainingMicros) return { kind: "preview", budget, failure: "budget-exhausted" }
  const quoteId = digest([input.task, item.taskId, item.attemptId, item.revision, item.manual, item.effort, item.batch, item.repair,
    plan.profile, budget, family.length])
  if (quoteId !== input.quoteId) return { kind: "preview", budget: { ...budget, quoteId } }
  return { kind: "ready", allocation }
}

/** Drop unused developer slots only after the actual decomposition is known. */
export function releaseWorkers(grant: CodeAllocation, workers: number): CodeAllocation {
  return { ...grant, slots: grant.slots.filter((slot) => slot.workerIndex === undefined || slot.workerIndex < workers) }
}

/** Compare the serialized envelope to the declared context. The reservation charges the full context. */
export function meterCodeCall(grant: CodeAllocation, event: CodeCharge): CodeAllocation {
  const [slot, ...slots] = grant.slots
  if (!slot || grant.blocked || grant.pending !== (event.kind === "settle"))
    return { ...grant, blocked: "budget-unknown" }
  if (event.kind === "dispatch") {
    const balance = grant.limitMicros - grant.earlierMeasured - grant.earlierCalculated - grant.measured - grant.calculated
    if (grant.slots.reduce((sum, item) => sum + item.ceilingMicros, 0) > balance)
      return { ...grant, blocked: "budget-exhausted" }
    if (slot.providerId !== event.providerId || slot.modelId !== event.modelId ||
        slot.pricing.currency !== grant.currency || slot.ceilingMicros !== priced(slot.pricing, slot.contextTokens, slot.outputTokens))
      return { ...grant, blocked: "budget-profile" }
    if (slot.role !== event.role || slot.workerIndex !== event.workerIndex || slot.outputTokens !== event.outputTokens ||
        event.bytes + event.outputTokens > slot.contextTokens) return { ...grant, blocked: "budget-context" }
    return { ...grant, pending: true }
  }
  const usage = event.usage
  if (!usage || (usage.cost !== undefined && usage.currency !== grant.currency))
    return { ...grant, blocked: "budget-unknown" }
  const amount = usage.cost === undefined ? priced(slot.pricing, usage.inputTokens, usage.outputTokens) : scaled(usage.cost, 1_000_000)
  if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(amount + grant.measured + grant.calculated + grant.earlierMeasured + grant.earlierCalculated))
    return { ...grant, blocked: "budget-unknown" }
  return {
    ...grant, slots, pending: false,
    measured: grant.measured + (usage.cost === undefined ? 0 : amount),
    calculated: grant.calculated + (usage.cost === undefined ? amount : 0),
    measuredRequests: grant.measuredRequests + Number(usage.cost !== undefined),
    calculatedRequests: grant.calculatedRequests + Number(usage.cost === undefined),
    ...(amount > slot.ceilingMicros || usage.inputTokens > slot.contextTokens || usage.outputTokens > slot.outputTokens ||
        usage.totalTokens > slot.contextTokens ? { blocked: "budget-overrun" } : {}),
  }
}

/** Release unused money on exit, preserving a possible debit and the separately authorized audit. */
export function closeCodeBudget(grant: CodeAllocation, keepAudit = false): CodeAllocation {
  return { ...grant, slots: grant.pending ? grant.slots.slice(0, 1) : keepAudit ? grant.slots.filter((s) => s.role === "audit") : [] }
}
