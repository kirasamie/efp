/** Convert a nonnegative decimal to a fraction without rounding a monetary ceiling down. */
function fraction(value: number) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError("Invalid budget value")
  const [mantissa, exponent = "0"] = value.toString().split("e")
  const [whole, decimals = ""] = mantissa.split(".")
  const power = Number(exponent) - decimals.length
  return {
    numerator: BigInt(whole + decimals) * 10n ** BigInt(Math.max(0, power)),
    denominator: 10n ** BigInt(Math.max(0, -power)),
  }
}

/** Multiply exact decimal prices before rounding up to the nearest integer unit. */
export function scaled(value: number, multiplier: number, conversion = 1) {
  const amount = fraction(value)
  const rate = fraction(conversion)
  const numerator = amount.numerator * BigInt(multiplier) * rate.numerator
  const denominator = amount.denominator * rate.denominator
  return Number((numerator + denominator - 1n) / denominator)
}

/** A per-million tariff is also a micro-unit per token. Input includes cache only once. */
export function priced(rate: { inputPerMillion: number; outputPerMillion: number }, input: number, output: number) {
  return scaled(rate.inputPerMillion, input) + scaled(rate.outputPerMillion, output)
}
