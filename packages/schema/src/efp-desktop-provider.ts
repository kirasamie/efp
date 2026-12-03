import { Schema } from "effect"

/** The supported presets share the OpenAI-compatible provider contract. */
export const ProviderKind = Schema.Literals(["polza", "custom"])

/** The connection metadata exposed to the Desktop renderer. */
export const ProviderProfile = Schema.Struct({
  kind: ProviderKind,
  name: Schema.String,
  baseUrl: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  hasKey: Schema.Boolean,
  revision: Schema.String,
})

export type ProviderProfile = typeof ProviderProfile.Type

/** A null key retains the existing credential for an unchanged connection. */
export const ProviderSave = Schema.Struct({
  kind: ProviderKind,
  name: Schema.String,
  baseUrl: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  key: Schema.NullOr(Schema.String),
  expectedRevision: Schema.NullOr(Schema.String),
})

export type ProviderSave = typeof ProviderSave.Type

/** A provider model ID suitable for saving as the manual selection. */
export const ProviderModel = Schema.Struct({ id: Schema.String })

export type ProviderModel = typeof ProviderModel.Type

/** A public failure code excludes exception details, provider bodies and credentials. */
export const ProviderFailure = Schema.Literals([
  "invalid-input",
  "key-required",
  "storage-unavailable",
  "not-configured",
  "stale-profile",
  "unauthorized",
  "rate-limited",
  "catalog-unavailable",
  "timeout",
  "request-failed",
  "unavailable",
])

export type ProviderFailure = typeof ProviderFailure.Type
