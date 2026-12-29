import { Schema } from "effect"
import { EfpDesktopAutoModels, EfpDesktopEffort } from "./efp-desktop-runtime.js"
import { WorkflowModelPricing, WorkflowTaskBudget } from "./efp-workflow-budget.js"

/** Only explicit HTTP loopback addresses can describe a connection without credentials. */
export function isLocalProviderUrl(input: string) {
  const value = input.trim()
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?(?:\/|$)/i.test(value) ||
      /[?#\\\u0000-\u0020]/.test(value)) return false
  const url = URL.parse(value)
  return !!url && url.port !== "0" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
}

/** Older installation records retain their original kind until saved as a custom connection. */
export const ProviderKind = Schema.Literals(["custom", "polza", "openrouter"])

/** Selects the source of model assignments in settings, independently of the chat mode. */
export const ProviderAssignmentMode = Schema.Literals(["automatic", "manual"])

/** Additional models expressly approved for use with this provider. */
export const ProviderAdditionalModels = Schema.Array(Schema.String).check(Schema.isMaxLength(15))

/** Read-only assignments for restoring manual settings on the same connection. */
const ProviderManualDraft = Schema.Struct({
  modelId: Schema.NullOr(Schema.String),
  modelIds: Schema.optionalKey(ProviderAdditionalModels),
  autoModels: Schema.optionalKey(EfpDesktopAutoModels),
  autoWorkerModels: Schema.optionalKey(EfpDesktopAutoModels),
})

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
  manualDraft: Schema.optionalKey(ProviderManualDraft),
  hasKey: Schema.Boolean,
  revision: Schema.String,
})

export type ProviderProfile = typeof ProviderProfile.Type

/** Explicit cross-connection overrides. Empty fields inherit a provider's approved Auto choices. */
export const ProviderRouting = Schema.Struct({
  decision: EfpDesktopAutoModels,
  worker: EfpDesktopAutoModels,
  review: EfpDesktopAutoModels,
})
export type ProviderRouting = typeof ProviderRouting.Type

const TokenBound = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000_000 }))
const Micros = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))

/** Approved upper bounds apply to one qualified physical model, never to a display label. */
export const ProviderBudgetRate = Schema.Struct({
  id: Schema.String.check(Schema.isBetweenLength(1, 256)),
  contextTokens: TokenBound,
  outputTokens: TokenBound,
  pricing: WorkflowModelPricing,
})
export type ProviderBudgetRate = typeof ProviderBudgetRate.Type

/** Optional per-root-session policy. Non-USD media requires an operator-supplied conversion ceiling. */
export const ProviderBudget = Schema.Struct({
  ...WorkflowTaskBudget.fields,
  rates: Schema.Array(ProviderBudgetRate).check(Schema.isMaxLength(16)),
  mediaUsdRate: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1_000_000))),
})
export type ProviderBudget = typeof ProviderBudget.Type

/** The settings screen can show recent costs without loading messages, file paths or full session IDs. */
export const ProviderSpending = Schema.Struct({
  session: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,12}$/)),
  currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)),
  limitMicros: Micros,
  calculatedMicros: Micros,
  reservedMicros: Micros,
  remainingMicros: Micros,
  inputTokens: Micros,
  outputTokens: Micros,
  requests: Micros,
  uncertain: Schema.Boolean,
})
export type ProviderSpending = typeof ProviderSpending.Type

/** Public references for the trusted settings form. Only the broker resolves the physical model and key. */
export const ProviderDirectory = Schema.Struct({
  profiles: Schema.Array(ProviderProfile).check(Schema.isMaxLength(4)),
  models: Schema.Array(Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    modelId: Schema.String,
    revision: Schema.String,
  })).check(Schema.isMaxLength(64)),
  routing: ProviderRouting,
  defaults: ProviderRouting,
  budget: Schema.optionalKey(ProviderBudget),
  spending: Schema.optionalKey(Schema.Array(ProviderSpending).check(Schema.isMaxLength(8))),
  revision: Schema.String,
})
export type ProviderDirectory = typeof ProviderDirectory.Type

/** User-facing profile labels, shared by the Windows store and the settings input. */
export function validAgentProfileName(name: string) {
  return name.length <= 48 && name === name.trim() && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,47}$/u.test(name) &&
    !/(?:\bbearer\s|(?:sk-|vapi_|ghp_|github_pat_)[a-z0-9_-]{8,})/i.test(name.normalize("NFKC"))
}

export const agentProfileKey = (name: string) => name.normalize("NFKC").toLowerCase()

/** Saved agent profiles contain one effort and its checks. Credentials and spending limits stay separate. */
export const ProviderAgentRules = Schema.Struct({
  minContext: Schema.Natural.check(Schema.isLessThanOrEqualTo(100_000_000)),
  uncensoredOnly: Schema.Boolean,
  requireWorker: Schema.Boolean,
  independentReview: Schema.Boolean,
})
export type ProviderAgentRules = typeof ProviderAgentRules.Type
export const ProviderAgentCheck = Schema.Struct({ effort: EfpDesktopEffort, rules: ProviderAgentRules })
export type ProviderAgentCheck = typeof ProviderAgentCheck.Type
export const ProviderAgentApproval = Schema.Struct({
  ...ProviderAgentCheck.fields,
  proof: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
})
export type ProviderAgentApproval = typeof ProviderAgentApproval.Type
const AgentName = Schema.String.check(Schema.isBetweenLength(1, 48))
const AgentVersion = Schema.String.check(Schema.isMaxLength(64))
const agentRequest = { expectedRevision: Schema.String }
export const ProviderAgentRequest = Schema.Union([
  Schema.Struct({ ...agentRequest, action: Schema.Literal("list") }),
  Schema.Struct({ ...agentRequest, action: Schema.Literal("recommend"), ...ProviderAgentCheck.fields }),
  Schema.Struct({ ...agentRequest, action: Schema.Literal("save"), ...ProviderAgentCheck.fields,
    version: AgentVersion, name: AgentName, routing: ProviderRouting }),
  Schema.Struct({ ...agentRequest, action: Schema.Literals(["load", "remove"]), version: AgentVersion, name: AgentName }),
])
export type ProviderAgentRequest = typeof ProviderAgentRequest.Type
export const ProviderAgentLibrary = Schema.Struct({
  version: AgentVersion,
  items: Schema.Array(Schema.Struct({ name: AgentName, effort: EfpDesktopEffort })).check(Schema.isMaxLength(8)),
  issue: Schema.optionalKey(Schema.Literals(["catalog", "no-match", "name", "full", "unavailable", "budget", "changed"])),
  proposal: Schema.optionalKey(Schema.Struct({
    ...ProviderAgentApproval.fields,
    decision: Schema.String,
    worker: Schema.optionalKey(Schema.String),
    review: Schema.optionalKey(Schema.String),
    facts: Schema.Array(Schema.Struct({
      id: Schema.String,
      uncensored: Schema.Boolean,
      contextLength: Schema.optionalKey(TokenBound),
      pricing: Schema.optionalKey(WorkflowModelPricing),
    })).check(Schema.isMaxLength(3)),
  })),
})
export type ProviderAgentLibrary = typeof ProviderAgentLibrary.Type

/** Reject a routing edit from a window that no longer sees the current connections. */
export const ProviderRoutingSave = Schema.Struct({
  expectedRevision: Schema.String,
  routing: ProviderRouting,
  /** Omission preserves a saved policy. Only an explicit null turns it off. */
  budget: Schema.optionalKey(Schema.NullOr(ProviderBudget)),
  /** Revalidate suggested assignments against current catalog snapshots at explicit apply. */
  checks: Schema.optionalKey(Schema.Array(ProviderAgentApproval).check(Schema.isMaxLength(3))),
})
export type ProviderRoutingSave = typeof ProviderRoutingSave.Type

/** Null keeps a same-endpoint key or opens a new keyless loopback connection. */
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
  /** Value explicitly reported by the provider. Unknown flags never match an opt-in filter. */
  uncensored: Schema.optionalKey(Schema.Boolean),
  offline: Schema.optionalKey(Schema.Boolean),
  /** Conflicting rows may be selected by exact ID but never qualify for automatic probes. */
  conflicting: Schema.optionalKey(Schema.Literal(true)),
  /** Advertised context window in tokens. */
  contextLength: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Advertised output limit in tokens. */
  maxCompletionTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  type: Schema.optionalKey(ProviderModelType),
  inputModalities: Schema.optionalKey(Schema.Array(ProviderModelModality)),
  outputModalities: Schema.optionalKey(Schema.Array(ProviderModelModality)),
  textPrice: Schema.optionalKey(Schema.Struct({
    inputPerMillion: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    outputPerMillion: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    currency: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
  })),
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

/** Returns the live catalog and its last known successful storage sequence. */
export const ProviderCatalogResult = Schema.Struct({
  models: Schema.Array(ProviderModel),
  catalogSequence: Schema.NullOr(Schema.Natural),
})
export type ProviderCatalogResult = typeof ProviderCatalogResult.Type

/** Returns the saved automatic assignment and the same catalog used to compute it. */
export const ProviderAutoConfiguration = Schema.Struct({ profile: ProviderProfile, ...ProviderCatalogResult.fields })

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
  "calibration-no-match",
  "unavailable",
])

export type ProviderFailure = typeof ProviderFailure.Type

/** Sanitized catalog data before storage assigns its sequence. */
export const ProviderCatalogSnapshotData = Schema.Struct({
  revision: Schema.String,
  models: Schema.Array(ProviderModel).check(Schema.isMaxLength(2000)),
  refreshedAt: Schema.NullOr(Schema.Natural),
  attemptedAt: Schema.Natural,
  nextAttemptAt: Schema.Natural,
  lastFailure: Schema.NullOr(ProviderFailure),
  addedIds: Schema.Array(Schema.String).check(Schema.isMaxLength(2000)),
  unavailableIds: Schema.Array(Schema.String).check(Schema.isMaxLength(2000)),
})

export type ProviderCatalogSnapshotData = typeof ProviderCatalogSnapshotData.Type

/** Storage-sequenced catalog snapshot for one saved revision. */
export const ProviderCatalogSnapshot = Schema.Struct({
  ...ProviderCatalogSnapshotData.fields,
  sequence: Schema.Natural,
  successfulSequence: Schema.NullOr(Schema.Natural),
})

export type ProviderCatalogSnapshot = typeof ProviderCatalogSnapshot.Type
