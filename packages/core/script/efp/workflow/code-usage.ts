import type { CodeSession, CodeUsageCounters } from "./code-receipt"
import type { ProviderTextResult } from "./provider-text"

type Reading = Pick<Partial<CodeUsageCounters>, "inputTokens" | "cachedTokens" | "outputTokens" | "cost" | "currency"> &
  { readonly knownTokens?: number | null }

/** Map the wire totals to the single, durable representation shared by the audit and sessions. */
export function codeReading({ totalTokens, ...rest }: NonNullable<ProviderTextResult["usage"]>) {
  return { ...rest, knownTokens: totalTokens }
}

/** Omit a subtotal when a measured response lacks that field or when units disagree. */
function sumReadings(before: Reading, next: Reading) {
  const count = (key: "inputTokens" | "cachedTokens" | "outputTokens" | "cost") => {
    const a = before[key]
    const b = next[key]
    if (b === undefined || (before.knownTokens != null && a === undefined)) return
    const sum = (a ?? 0) + b
    return Number.isFinite(sum) ? sum : undefined
  }
  const cost = before.knownTokens != null && before.currency !== next.currency ? undefined : count("cost")
  const inputTokens = count("inputTokens")
  const cachedTokens = count("cachedTokens")
  const outputTokens = count("outputTokens")
  return {
    knownTokens: (before.knownTokens ?? 0) + (next.knownTokens ?? 0),
    ...(inputTokens !== undefined && { inputTokens }),
    ...(cachedTokens !== undefined && { cachedTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cost !== undefined && next.currency && { cost, currency: next.currency }),
  }
}

/** A dispatch and its measurement arrive separately. A replay sends neither. */
export function codeUsage(before?: CodeUsageCounters, dispatched = false, reading?: Reading): CodeUsageCounters {
  const usage = before ?? { knownTokens: null, measuredAttempts: 0, totalAttempts: 0 }
  const totalAttempts = usage.totalAttempts + Number(dispatched)
  if (reading?.knownTokens == null) return { ...usage, totalAttempts }
  return { ...sumReadings(usage, reading), totalAttempts, measuredAttempts: usage.measuredAttempts + 1 }
}

/** The host reports the entire trace after each step. Preserve existing meters by session identity. */
export function meteredSessions(trace: readonly CodeSession[], previous?: readonly CodeSession[],
  reading?: Reading): readonly CodeSession[] {
  return trace.map((item, index) => {
    const old = previous?.find((session) => session.sessionId === item.sessionId)
    const { inputTokens, cachedTokens, outputTokens, knownTokens, cost, currency, ...identity } = item
    const before = old ?? { inputTokens, cachedTokens, outputTokens, knownTokens, cost, currency }
    if (!reading || index !== trace.length - 1) return { ...old, ...identity }
    return { ...identity, ...sumReadings(before, reading) }
  })
}
