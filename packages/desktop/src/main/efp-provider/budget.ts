import type { ProviderBudget, ProviderBudgetRate, ProviderFailure } from "@opencode/schema/efp-desktop-provider"
import type { WorkflowBudgetFailure } from "@opencode/schema/efp-workflow-budget"
import { priced, scaled } from "@opencode/util/efp-budget"
import { Effect, Option, Schema } from "effect"

import { BudgetBlock, budgetFailure, type BudgetContext, type BudgetLedger, type Charge } from "./budget-ledger"
import { completionFrames } from "./broker-response"
import type { MediaFailure, MediaHost, MediaOperation } from "./media"
import type { VideoSettlement } from "./video-recovery"

export type CompletionFailure = ProviderFailure | WorkflowBudgetFailure
type Entry = ReturnType<BudgetLedger["reserve"]>
const record = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const object = (value: unknown) => Option.getOrUndefined(record(value))
const usage = Schema.decodeUnknownOption(Schema.Struct({
  prompt_tokens: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000_000 })),
  completion_tokens: Schema.Natural.check(Schema.isLessThanOrEqualTo(100_000_000)),
  total_tokens: Schema.optionalKey(Schema.Natural),
}))

/** Recheck the sealed policy as well as renderer input. A missing model never inherits another model's price. */
export function validBudget(policy: ProviderBudget) {
  return policy.rates.length > 0 && new Set(policy.rates.map(rate => rate.id)).size === policy.rates.length &&
    (policy.currency !== "USD" || policy.mediaUsdRate === undefined) &&
    policy.rates.every(rate => rate.pricing.currency === policy.currency && rate.outputTokens <= rate.contextTokens &&
      Number.isSafeInteger(priced(rate.pricing, rate.contextTokens, rate.outputTokens)))
}

/** Chat attachment prices cannot be inferred from text prices. The separate media endpoint has its own quote. */
function textOnly(message: Schema.Json) {
  const item = object(message)
  if (!item || item.audio || item.images || item.attachments) return false
  const content = item.content
  if (content == null || typeof content === "string") return true
  return Array.isArray(content) && content.every(value => {
    const part = object(value)
    return part?.type === "text" && typeof part.text === "string"
  })
}

// A filtered completion can be billed even though it failed. Require the same complete, consistent usage below.
const finished = new Set(["stop", "end", "length", "tool_calls", "function_call", "model_context_window_exceeded", "content_filter"])

/** A breakdown is a subset of its billed total. Alternate names for the same counter must agree. */
function consistent(report: Record<string, Schema.Json>, input: number, output: number) {
  const prompt = object(report.prompt_tokens_details)
  const completion = object(report.completion_tokens_details)
  if ((report.prompt_tokens_details != null && !prompt) || (report.completion_tokens_details != null && !completion))
    return false
  const subset = (max: number, ...fields: unknown[]) => {
    const values = fields.filter(value => value != null)
    if (!values.length) return 0
    const value = values[0]
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max &&
      values.every(other => other === value) ? value : NaN
  }
  const cached = subset(input, prompt?.cached_tokens, report.prompt_cache_hit_tokens, report.cached_tokens,
    report.cache_read_input_tokens)
  const written = subset(input, prompt?.cache_write_tokens, report.cache_created_input_tokens)
  const reasoning = subset(output, completion?.reasoning_tokens, report.reasoning_tokens)
  const predicted = subset(output, completion?.accepted_prediction_tokens) + subset(output, completion?.rejected_prediction_tokens)
  return cached + written <= input && reasoning <= output && predicted <= output
}

/** Only an unambiguous final usage record can release the unused portion of a reservation. */
function debit(body: Uint8Array, contentType: string, rate: ProviderBudgetRate, maximum: number): Charge | undefined {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(body)
  let result: Charge | undefined
  let done = false
  let final = false
  for (const data of completionFrames(text, contentType)) {
    if (done) return
    if (data === "[DONE]") {
      done = true
      continue
    }
    const value = object(JSON.parse(data))
    if (!value || value.error != null || result || (value.choices != null && !Array.isArray(value.choices))) return
    const choices = Array.isArray(value.choices) ? value.choices : []
    if (choices.length > 1 || (final && choices.length)) return
    const choice = object(choices[0])
    if (choices.length && (!choice || choice.error != null || (choice.index != null && choice.index !== 0))) return
    if (choice?.finish_reason != null) {
      if (typeof choice.finish_reason !== "string" || !finished.has(choice.finish_reason)) return
      final = true
    }
    if (choice?.native_finish_reason != null &&
        (typeof choice.native_finish_reason !== "string" || /error|fail|abort|cancel/i.test(choice.native_finish_reason)))
      return
    if (value.usage != null && choice?.usage != null) return
    const source = value.usage ?? choice?.usage
    if (source == null) continue
    const counts = Option.getOrUndefined(usage(source))
    if (!final || !counts || counts.completion_tokens > maximum ||
        counts.prompt_tokens + counts.completion_tokens > rate.contextTokens ||
        (counts.total_tokens !== undefined && counts.total_tokens !== counts.prompt_tokens + counts.completion_tokens))
      return
    const micros = priced(rate.pricing, counts.prompt_tokens, counts.completion_tokens)
    const report = object(source)
    if (!report || !consistent(report, counts.prompt_tokens, counts.completion_tokens) ||
        (report.currency != null && report.currency !== rate.pricing.currency)) return
    // The operator's tariff must cover even the cost declared by a provider in its approved currency.
    if (report.cost != null &&
        (typeof report.cost !== "number" || report.cost < 0 || scaled(report.cost, 1_000_000) > micros)) return
    result = {
      micros,
      input: counts.prompt_tokens, output: counts.completion_tokens,
    }
  }
  if (contentType === "text/event-stream" && !done) return
  return result
}

/** A terminal local error cannot make an interrupted operation refundable. */
function close(entry: Entry) {
  return Effect.try({ try: () => entry.finish(), catch: budgetFailure }).pipe(Effect.ignore)
}

/** Hold full context and a forced output ceiling before any approved provider sees the request. */
export const budgetedChat = Effect.fnUntraced(function* (
  ledger: BudgetLedger,
  policy: ProviderBudget,
  context: BudgetContext | undefined,
  id: string,
  request: Record<string, Schema.Json>,
  send: (body: string, admit: () => void) => Effect.Effect<Response, CompletionFailure>,
) {
  if (!context) return yield* Effect.fail("budget-history" as const)
  const rate = policy.rates.find(row => row.id === id)
  if (!rate || !Array.isArray(request.messages) || !request.messages.every(textOnly))
    return yield* Effect.fail("budget-pricing" as const)
  const field = request.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens"
  const wanted = request[field] ?? rate.outputTokens
  if (typeof wanted !== "number" || !Number.isSafeInteger(wanted) || wanted < 1 ||
      (field === "max_completion_tokens" && request.max_tokens !== undefined))
    return yield* Effect.fail("budget-context" as const)
  const maximum = Math.min(rate.outputTokens, wanted)
  const ceiling = priced(rate.pricing, rate.contextTokens, maximum)
  const body = JSON.stringify({
    ...request, [field]: maximum,
    ...(request.stream === true && { stream_options: { include_usage: true } }),
  })
  // Use the same conservative bound as Workflow when the endpoint has no trusted tokenizer.
  if (Buffer.byteLength(body) + maximum > rate.contextTokens) return yield* Effect.fail("budget-context" as const)
  let entry: Entry | undefined
  return yield* send(body, () => {
    if (entry) throw new BudgetBlock("budget-busy")
    entry = ledger.reserve(context, policy, ceiling)
  }).pipe(
    Effect.flatMap(Effect.fnUntraced(function* (response: Response) {
      const admitted = entry
      if (!admitted) return yield* Effect.fail("budget-unavailable" as const)
      const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
      if (!response.ok || !response.body || (type !== "text/event-stream" && type !== "application/json"))
        return response
      // The provider service has already bounded and inspected the complete response, including streamed secrets.
      const bytes = yield* Effect.tryPromise({
        try: () => response.arrayBuffer(),
        catch: (): WorkflowBudgetFailure => "budget-unknown",
      })
      yield* Effect.try({
        try: () => admitted.finish(debit(new Uint8Array(bytes), type, rate, maximum)),
        catch: budgetFailure,
      })
      // Preserve the model reply even when usage was omitted. Subsequent admissions will see the held charge.
      return new Response(bytes, { status: response.status, headers: response.headers })
    })),
    Effect.ensuring(Effect.suspend(() => entry ? close(entry) : Effect.void)),
  )
})

/** Keep native approval mandatory. Only an approved estimate can reserve funds for a paid media operation. */
export const budgetedMedia = Effect.fnUntraced(function* (
  ledger: BudgetLedger,
  policy: ProviderBudget,
  run: MediaOperation,
  revision: string,
  input: Parameters<MediaOperation>[1],
  signal: AbortSignal,
  confirm: MediaHost["confirm"],
) {
  const conversion = policy.currency === "USD" ? 1 : policy.mediaUsdRate
  if (conversion === undefined) return yield* Effect.fail<MediaFailure>("budget-blocked")
  let entry: Entry | undefined
  let micros = 0
  let denied = false
  const consent: MediaHost["confirm"] = async (proposal, pending, beforeReserve) => {
    if (entry || denied || signal.aborted || pending.aborted) return false
    if (!await confirm(proposal, pending) || signal.aborted || pending.aborted) return false
    beforeReserve?.()
    try {
      micros = scaled(proposal.usd, 1_000_000, conversion)
      entry = ledger.reserve({ session: input.session }, policy, micros)
      return true
    } catch {
      denied = true
      return false
    }
  }
  const settle: VideoSettlement = (usd, record) => {
    if (!entry || scaled(usd, 1_000_000, conversion) !== micros) throw new BudgetBlock("budget-unknown")
    entry.finish({ micros, input: 0, output: 0 }, record)
  }
  // An accepted video job has already consumed its quote. Retrieving the MP4 must not reserve it again.
  return yield* run(revision, input, signal, consent, input.operation === "video" ? settle : undefined).pipe(
    Effect.mapError(error => denied ? "budget-blocked" as const : error),
    Effect.flatMap(result => Effect.try({
      try: () => {
        settle(result.usd)
        return result
      },
      catch: (): MediaFailure => "budget-blocked",
    })),
    Effect.ensuring(Effect.suspend(() => entry ? close(entry) : Effect.void)),
  )
})
