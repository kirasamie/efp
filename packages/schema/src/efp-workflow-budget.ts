import { Schema } from "effect"
import { optional } from "./schema.js"

const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))
const Amount = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }))
const Micros = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))

/** Only these public reasons may pass from a receipt to CLI diagnostics. */
export const WorkflowBudgetFailure = Schema.Literals([
  "budget-profile", "budget-unavailable", "budget-history", "budget-busy", "budget-pricing",
  "budget-context", "budget-exhausted", "budget-unknown", "budget-overrun",
]).annotate({ identifier: "EFP.WorkflowBudgetFailure" })
export type WorkflowBudgetFailure = typeof WorkflowBudgetFailure.Type

/** Server-owned spending ceiling in currency units, with at most six fractional digits. */
export const WorkflowTaskBudget = Schema.Struct({
  currency: Currency,
  limit: Amount.check(Schema.makeFilter((value) => Number(value.toFixed(6)) === value)),
}).annotate({ identifier: "EFP.WorkflowTaskBudget" })
export interface WorkflowTaskBudget extends Schema.Schema.Type<typeof WorkflowTaskBudget> {}

/** Operator-confirmed worst-case text rates, including cached input and reasoning output. */
export const WorkflowModelPricing = Schema.Struct({
  currency: Currency,
  inputPerMillion: Amount,
  outputPerMillion: Amount,
}).annotate({ identifier: "EFP.WorkflowModelPricing" })
export interface WorkflowModelPricing extends Schema.Schema.Type<typeof WorkflowModelPricing> {}

/** Only this opaque digest may be submitted to confirm the server's estimate. */
export const WorkflowQuoteId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
  .annotate({ identifier: "EFP.WorkflowQuoteId" })

/** One possible provider request. A separate audit never authorizes itself. */
const RequestEstimate = Schema.Struct({
  role: Schema.Literals(["decision", "developer", "reviewer", "audit"]),
  providerId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,128}$/)),
  modelId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/)),
  contextTokens: Schema.Natural,
  outputTokens: Schema.Natural,
  pricing: WorkflowModelPricing,
  choice: Schema.Literals(["manual", "auto", "connection", "fallback"]),
  ceilingMicros: Micros,
})

/** Amounts are millionths of one currency unit. Pending charges stay reserved, never priced as zero. */
export const WorkflowCodeBudget = Schema.Struct({
  currency: Currency,
  limitMicros: Micros,
  measuredMicros: Micros,
  calculatedMicros: Micros,
  measuredRequests: Schema.Natural,
  calculatedRequests: Schema.Natural,
  reservedMicros: Micros,
  remainingMicros: Micros,
  uncertain: Schema.Boolean,
  requests: Schema.Array(RequestEstimate).check(Schema.isMaxLength(8)),
  estimateMicros: Micros,
  quoteId: optional(WorkflowQuoteId),
}).check(Schema.makeFilter((budget) =>
  budget.requests.every((request) => request.pricing.currency === budget.currency) &&
  budget.requests.reduce((sum, request) => sum + request.ceilingMicros, 0) === budget.estimateMicros &&
  budget.remainingMicros === Math.max(0, budget.limitMicros - budget.measuredMicros - budget.calculatedMicros - budget.reservedMicros) &&
  (!budget.quoteId || (budget.reservedMicros === 0 && budget.estimateMicros <= budget.remainingMicros)),
)).annotate({ identifier: "EFP.WorkflowCodeBudget" })
export interface WorkflowCodeBudget extends Schema.Schema.Type<typeof WorkflowCodeBudget> {}
