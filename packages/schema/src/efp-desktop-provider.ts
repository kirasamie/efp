import { Schema } from "effect"
import { EfpDesktopAutoModels } from "./efp-desktop-runtime.js"

/** The supported presets share the OpenAI-compatible provider contract. */
export const ProviderKind = Schema.Literals(["custom", "polza", "openrouter"])

/** Selects the source of model assignments in settings, independently of the chat mode. */
export const ProviderAssignmentMode = Schema.Literals(["automatic", "manual"])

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
    catalog: { path: "/models?type=chat&include_providers=true&include_capabilities=true", authorization: "none" },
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
  assignmentMode: Schema.optionalKey(ProviderAssignmentMode),
  policyVersion: Schema.optionalKey(Schema.String),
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
  assignmentMode: Schema.optionalKey(ProviderAssignmentMode),
  key: Schema.NullOr(Schema.String),
  expectedRevision: Schema.NullOr(Schema.String),
})

export type ProviderSave = typeof ProviderSave.Type

/** Recognized categories from the provider's catalog, distinct from input and output modalities. */
export const ProviderModelType = Schema.Literals([
  "chat", "image", "embedding", "audio", "video", "tts", "stt", "classification",
])

/** Known catalog modalities that can cross the Desktop IPC boundary. */
export const ProviderModelModality = Schema.Literals(["text", "image", "audio", "video", "embeddings"])

/** Status claimed by the catalog, with missing metadata treated as unknown. */
export const ProviderModelCapability = Schema.Literals(["supported", "rejected", "ignored", "unknown"])

/** Explicitly recognized reasoning values; other provider values remain unadvertised. */
export const ProviderModelReasoningEffort = Schema.Literals(["low", "medium", "high"])

/** A model ID with optional catalog facts, which do not authorize execution or prove key access. */
export const ProviderModel = Schema.Struct({
  id: Schema.String,
  type: Schema.optionalKey(ProviderModelType),
  inputModalities: Schema.optionalKey(Schema.Array(ProviderModelModality)),
  outputModalities: Schema.optionalKey(Schema.Array(ProviderModelModality)),
  capabilities: Schema.optionalKey(
    Schema.Struct({
      tools: Schema.optionalKey(ProviderModelCapability),
      jsonSchemaStrict: Schema.optionalKey(ProviderModelCapability),
      reasoningEffort: Schema.optionalKey(ProviderModelCapability),
      reasoningEffortValues: Schema.optionalKey(Schema.Array(ProviderModelReasoningEffort)),
    }),
  ),
})

export type ProviderModel = typeof ProviderModel.Type

/** Returns the saved automatic assignment and the same catalog used to compute it. */
export const ProviderAutoConfiguration = Schema.Struct({ profile: ProviderProfile, models: Schema.Array(ProviderModel) })

export type ProviderAutoConfiguration = typeof ProviderAutoConfiguration.Type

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
