export * as SessionUsage from "./usage.js"

import { Usage } from "@opencode/ai/effect"
import { BigDecimal } from "effect"
import { efpDesktopProviderId } from "@opencode/schema/efp-desktop-runtime"
import { Money } from "@opencode/schema/money"
import type { TokenUsage } from "@opencode/schema/token-usage"
import type { Model } from "@opencode/schema/model"

const finite = (value: number) => (Number.isFinite(value) ? value : 0)
const safe = (value: number | undefined) => Math.max(0, finite(value ?? 0))

export const tokens = (usage: Usage | undefined): TokenUsage.Info => ({
  input: safe(usage?.nonCachedInputTokens),
  output: safe(usage && Usage.visibleOutputTokens(usage)),
  reasoning: safe(usage?.reasoningTokens),
  cache: {
    read: safe(usage?.cacheReadInputTokens),
    write: safe(usage?.cacheWriteInputTokens),
  },
})

// Catalog pricing is the fallback for endpoints that don't report what they charged (`Usage.cost`).
export function calculateCost(costs: Model.Info["cost"], usage: TokenUsage.Info) {
  const context = usage.input + usage.cache.read + usage.cache.write
  const tier = costs
    .filter((cost) => cost.tier?.type === "context" && context > cost.tier.size)
    .toSorted((a, b) => (b.tier?.size ?? 0) - (a.tier?.size ?? 0))[0]
  const cost = tier ?? costs.find((cost) => cost.tier === undefined)
  if (!cost) return Money.USD.zero
  return Money.USD.make(
    (usage.input * finite(cost.input) +
      (usage.output + usage.reasoning) * finite(cost.output) +
      usage.cache.read * finite(cost.cache.read) +
      usage.cache.write * finite(cost.cache.write)) /
      1_000_000,
  )
}

export type Recorded = {
  readonly tokens: TokenUsage.Info
  readonly cost: Money.USD
  readonly billing?: Money.Billing
}

/** A missing receipt cannot be inferred from catalog pricing or a budget reservation. */
export const unconfirmed: Money.Billing = { amounts: [], partial: true }

/** Accumulate decimal subtotals by unit, preserving missing coverage through every subsequent addition. */
export function combine(a: Money.Billing, b: Money.Billing): Money.Billing {
  const totals = new Map<string, BigDecimal.BigDecimal>()
  for (const { currency, amount } of [...a.amounts, ...b.amounts]) {
    const n = BigDecimal.fromStringUnsafe(amount)
    const previous = totals.get(currency)
    totals.set(currency, previous ? BigDecimal.sum(previous, n) : n)
  }
  return {
    amounts: Array.from(totals, ([currency, value]) => ({ currency, amount: BigDecimal.format(value) })),
    partial: a.partial || b.partial,
  }
}

/** Managed endpoints require a unit. The legacy cost column can only receive USD. */
export const record = (usage: Usage | undefined, costs: Model.Info["cost"], provider?: string): Recorded => {
  const normalized = tokens(usage)
  const charge = usage?.charge
  if (charge !== undefined || provider === efpDesktopProviderId) {
    return {
      tokens: normalized,
      cost: charge?.currency === "USD" ? Money.USD.make(charge.amount) : Money.USD.zero,
      billing: charge
        ? {
            amounts: [
              { currency: charge.currency, amount: BigDecimal.format(BigDecimal.fromNumberUnsafe(charge.amount)) },
            ],
            partial: false,
          }
        : unconfirmed,
    }
  }
  return {
    tokens: normalized,
    // Keep the existing USD contract for standard routes with no explicit currency.
    cost: usage?.cost === undefined ? calculateCost(costs, normalized) : Money.USD.make(usage.cost),
  }
}

/** Sum auxiliary calls once, even when only some of them supplied a receipt. */
export const add = (a: Recorded, b: Recorded): Recorded => ({
  cost: Money.USD.make(a.cost + b.cost),
  ...(a.billing || b.billing ? { billing: combine(a.billing ?? unconfirmed, b.billing ?? unconfirmed) } : {}),
  tokens: {
    input: a.tokens.input + b.tokens.input,
    output: a.tokens.output + b.tokens.output,
    reasoning: a.tokens.reasoning + b.tokens.reasoning,
    cache: {
      read: a.tokens.cache.read + b.tokens.cache.read,
      write: a.tokens.cache.write + b.tokens.cache.write,
    },
  },
})
