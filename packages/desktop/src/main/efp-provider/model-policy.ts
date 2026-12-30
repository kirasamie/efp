import { isLocalProviderUrl, type ProviderModel } from "@opencode/schema/efp-desktop-provider"
import { efpDesktopEfforts, type EfpDesktopAutoModels } from "@opencode/schema/efp-desktop-runtime"
import { Option, Schema } from "effect"

type Effort = (typeof efpDesktopEfforts)[number]

/** Supplies ordered, verified exact catalog IDs for each supported effort class. */
export interface DesktopAutoPolicy {
  readonly version: string
  readonly classes: Readonly<Record<Effort, readonly string[]>>
}

/** Validates the local, endpoint-scoped policy before its model IDs can influence Auto. */
const PolicyConfig = Schema.fromJsonString(Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^[\w.-]{1,80}$/)),
  connections: Schema.Record(Schema.String, Schema.Struct({
    low: Schema.Array(Schema.String.check(Schema.isPattern(/^[!-~]{1,256}$/))).check(Schema.isMaxLength(64)),
    standard: Schema.Array(Schema.String.check(Schema.isPattern(/^[!-~]{1,256}$/))).check(Schema.isMaxLength(64)),
    high: Schema.Array(Schema.String.check(Schema.isPattern(/^[!-~]{1,256}$/))).check(Schema.isMaxLength(64)),
  })),
}))

/** Limits HTTP to loopback and rejects resource URLs that would duplicate an API path. */
export function normalizeBaseUrl(input: string) {
  if (input.length > 2048 || /[?#\\\u0000-\u0020]/.test(input.trim())) return
  const local = isLocalProviderUrl(input)
  if (!local && !/^https:\/\//i.test(input.trim())) return
  const url = URL.parse(input.trim())
  if (!url || (!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return
  const baseUrl = url.href.replace(/\/+$/, "")
  if (/\/(?:chat\/completions|models)$/i.test(baseUrl)) return
  return baseUrl.length <= 2048 ? baseUrl : undefined
}

/** Loads reviewed class mappings for exact API destinations, or disables Auto when the policy is invalid. */
export function readDesktopAutoPolicy(raw: string | undefined) {
  const policies = new Map<string, DesktopAutoPolicy>()
  if (!raw || raw.length > 128_000) return policies
  const config = Option.getOrUndefined(Schema.decodeUnknownOption(PolicyConfig, { onExcessProperty: "error" })(raw))
  if (!config) return policies
  for (const [endpoint, classes] of Object.entries(config.connections)) {
    const ids = efpDesktopEfforts.flatMap((effort) => classes[effort])
    if (endpoint !== normalizeBaseUrl(endpoint) || new Set(ids).size !== ids.length) continue
    policies.set(endpoint, { version: config.version, classes })
  }
  return policies
}

/** An exact reviewed ID stays eligible only when all matching catalog rows explicitly support text and tools. */
function admittedModel(models: readonly ProviderModel[], id: string) {
  const matches = models.filter((model) => model.id === id)
  return (
    matches.length > 0 &&
    matches.every(
      (model) =>
        !model.offline && !model.conflicting && model.type === "chat" &&
        model.inputModalities?.includes("text") &&
        model.outputModalities?.includes("text") &&
        model.capabilities?.tools === "supported",
    )
  )
}

/** Resolves verified models from the connected catalog with Workers limited to the preceding class. */
export function resolveDesktopAutoProfile(
  policy: DesktopAutoPolicy,
  models: readonly ProviderModel[],
): {
  readonly autoModels: EfpDesktopAutoModels
  readonly autoWorkerModels: EfpDesktopAutoModels
  readonly modelIds: readonly string[]
  readonly policyVersion: string
} {
  const eligible = new Map(efpDesktopEfforts.map((effort) => [
    effort,
    policy.classes[effort].find((id) =>
      !efpDesktopEfforts.some((other) => other !== effort && policy.classes[other].includes(id)) &&
      admittedModel(models, id),
    ),
  ] as const))
  const autoModels: Partial<Record<Effort, string>> = {}
  const autoWorkerModels: Partial<Record<Effort, string>> = {}
  const modelIds = new Set<string>()
  for (const [index, effort] of efpDesktopEfforts.entries()) {
    const id = eligible.get(effort)
    if (!id) continue
    autoModels[effort] = id
    modelIds.add(id)
    const preceding = efpDesktopEfforts[index - 1]
    const worker = preceding && eligible.get(preceding)
    if (worker && worker !== id) {
      autoWorkerModels[effort] = worker
      modelIds.add(worker)
    }
  }
  return { autoModels, autoWorkerModels, modelIds: [...modelIds], policyVersion: policy.version }
}
