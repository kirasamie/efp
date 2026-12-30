import type { MoneyBilling } from "@opencode/client/promise"
import type { Display } from "./index"

/** Never round a nonzero micro-charge to a free call in the compact header. */
export function money(locale: string, currency: string, amount: number) {
  const maximum = amount < 0.01 ? 4 : 2
  const fmt = new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    currencyDisplay: currency === "RUB" ? "narrowSymbol" : "symbol",
    maximumFractionDigits: maximum,
  })
  const min = 10 ** -maximum
  return amount > 0 && amount < min ? "<" + fmt.format(min) : fmt.format(amount)
}

/** Render the exact stored decimal, including amounts beyond binary floating-point precision. */
export function receipt(locale: string, currency: string, amount: string) {
  const [whole, fraction = ""] = amount.split(".")
  const fmt = new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    currencyDisplay: currency === "RUB" ? "narrowSymbol" : "symbol",
    ...(fraction.length ? { minimumFractionDigits: fraction.length } : {}),
  })
  const digits = new Intl.NumberFormat(locale, {
    useGrouping: false,
    minimumIntegerDigits: Math.max(fraction.length, 1),
  })
  return fmt
    .formatToParts(BigInt(whole))
    .map((part) => (part.type === "fraction" && fraction ? digits.format(BigInt(fraction)) : part.value))
    .join("")
}

/** A local rate is the amount of the source currency per one unit of the selected display currency. */
export function rate(raw: string | undefined) {
  const value = raw?.trim().replace(",", ".")
  if (!value || !/^\d{1,12}(?:\.\d{1,10})?$/.test(value)) return
  const number = Number(value)
  if (number > 0) return number
}

/** Convert all confirmed units or none. Never present an incomplete subtotal as a converted total. */
export function estimate(billing: MoneyBilling, display: Display | undefined, locale: string) {
  if (!display?.target || billing.partial || !billing.amounts.length) return
  let sum = 0
  let changed = false
  for (const { currency, amount } of billing.amounts) {
    if (currency === display.target) {
      sum += Number(amount)
      continue
    }
    const value = rate(display.rates[display.target + "/" + currency])
    if (!value) return
    changed = true
    sum += Number(amount) / value
  }
  if (changed && Number.isFinite(sum)) return "≈ " + money(locale, display.target, sum)
}

/** Header text uses the same receipt as the context panel. Keep long, mixed statements in the panel. */
export function compact(billing: MoneyBilling, display: Display | undefined, locale: string) {
  const converted = estimate(billing, display, locale)
  if (converted) return converted
  const [first, ...others] = billing.amounts
  if (!first) return "—"
  const suffix = others.length ? " +" + others.length : ""
  return money(locale, first.currency, Number(first.amount)) + suffix + (billing.partial ? " *" : "")
}
