import { Schema } from "effect"
import { EfpDesktopAutoModels } from "./efp-desktop-runtime.js"

/** The supported presets share the OpenAI-compatible provider contract. */
export const ProviderKind = Schema.Literals(["custom", "polza", "openrouter"])

/** Provides display and catalog defaults keyed by stable provider preset ID. */
export const ProviderPresets = {
  custom: {
    name: null,
    baseUrl: null,
    catalog: { path: "/models", authorization: "bearer" },
  },
  polza: {
    name: "Polza AI",
    baseUrl: "https://polza.ai/api/v1",
    catalog: { path: "/models?type=chat", authorization: "none" },
  },
  openrouter: {
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    catalog: { path: "/models", authorization: "bearer" },
  },
} as const satisfies Record<
  typeof ProviderKind.Type,
  {
    readonly name: string | null
    readonly baseUrl: string | null
    readonly catalog: { readonly path: string; readonly authorization: "none" | "bearer" }
  }
>

/** Additional models expressly approved for use with this provider. */
export const ProviderAdditionalModels = Schema.Array(Schema.String).check(Schema.isMaxLength(15))

/** The connection metadata exposed to the Desktop renderer. */
export const ProviderProfile = Schema.Struct({
  kind: ProviderKind,
  name: Schema.String,
  baseUrl: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  modelIds: Schema.optionalKey(ProviderAdditionalModels),
  autoModels: Schema.optionalKey(EfpDesktopAutoModels),
  autoWorkerModels: Schema.optionalKey(EfpDesktopAutoModels),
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
  modelIds: Schema.optionalKey(ProviderAdditionalModels),
  autoModels: Schema.optionalKey(EfpDesktopAutoModels),
  autoWorkerModels: Schema.optionalKey(EfpDesktopAutoModels),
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
