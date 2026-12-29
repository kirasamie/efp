export * as Money from "./money.js"

import { Schema } from "effect"
import { statics } from "./schema.js"

export const USD = Schema.Finite.pipe(
  Schema.brand("Money.USD"),
  Schema.annotate({ identifier: "Money.USD" }),
  statics((schema) => ({ zero: schema.make(0) })),
)
export type USD = typeof USD.Type

/** ISO currency on an explicit provider receipt, independent of the model's catalog unit. */
export const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))

/** One provider-reported amount before normalization into a session total. */
export const Charge = Schema.Struct({
  currency: Currency,
  amount: Schema.Finite.check(
    Schema.isBetween({ minimum: 0, maximum: 1e15 }),
    Schema.makeFilter((value) => Number(value.toFixed(12)) === value),
  ),
})
export type Charge = typeof Charge.Type

/** Confirmed subtotals for the session and its descendants. Decimal strings avoid rounding each call to cents. */
export const Billing = Schema.Struct({
  amounts: Schema.Array(
    Schema.Struct({
      currency: Currency,
      amount: Schema.String.check(Schema.isPattern(/^\d{1,40}(?:\.\d{1,12})?$/)),
    }),
  ),
  partial: Schema.Boolean,
}).annotate({ identifier: "Money.Billing" })
export type Billing = typeof Billing.Type

export const USDPerMillionTokens = Schema.Finite.pipe(
  Schema.brand("Money.USDPerMillionTokens"),
  Schema.annotate({ identifier: "Money.USDPerMillionTokens" }),
  statics((schema) => ({ zero: schema.make(0) })),
)
export type USDPerMillionTokens = typeof USDPerMillionTokens.Type
