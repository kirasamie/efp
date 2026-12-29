import { createHash } from "node:crypto"
import { Redacted, Schema } from "effect"
import { CodeModels, type CodeRoute } from "./code-receipt"
import { readProviderTextConfig, readProviderTextConnection, type ProviderTextConfig, type ProviderTextConnection } from "./provider-text"

/** The decision connection remains the default. Each child override supplies the entire destination. */
export type CodeConnections = Partial<Record<"developer" | "reviewer", ProviderTextConfig>>

const roles = ["developer", "reviewer"] as const
const fields = ["AI_API_PROVIDER", "AI_API_BASE_URL", "AI_API_KEY", "AI_MODEL_ID", "AI_API_CURRENCY",
  "AI_API_REASONING_FORMAT", "AI_API_RESPONSE_FORMAT"]
const isModel = Schema.is(CodeModels.fields.decision)
const invalid = () => new Error("Invalid Workflow role connection")

/** Fail closed on partial overrides instead of falling back to a different provider or credential. */
export function readCodeConnections(env: Readonly<Record<string, string | undefined>>): CodeConnections | undefined {
  const result: CodeConnections = {}
  for (const role of roles) {
    const prefix = "EFP_" + role.toUpperCase() + "_"
    if (!fields.some((name) => env[prefix + name] !== undefined)) continue
    const config = readProviderTextConfig(Object.fromEntries(fields.map((name) => [name, env[prefix + name]])))
    if (!config) throw invalid()
    result[role] = config
  }
  if (!result.developer && !result.reviewer) return
  validateCodeConnections(readProviderTextConfig(env) ?? readProviderTextConnection(env), result)
  return result
}

/** Matches credentials even in normalized public identifiers, including lowercased provider names. */
export function exposesCodeKey(value: string, keys: readonly string[]) {
  return keys.some((key) => value.toLowerCase().includes(key.toLowerCase()))
}

/** Validate injected server options too, before a catalog lookup, generation or public model preview. */
export function validateCodeConnections(source: ProviderTextConnection | undefined, connections?: CodeConnections) {
  if (!connections) return
  if (!source || (!connections.developer && !connections.reviewer) ||
      Object.keys(connections).some((role) => role !== "developer" && role !== "reviewer")) throw invalid()
  for (const role of roles) {
    const config = connections[role]
    if (role in connections && !isModel(config?.model)) throw invalid()
  }
  validateProviderFields([source, ...Object.values(connections)])
}

/** Apply the same public field and credential checks to an isolated primary connection. */
export function validateProviderFields(configs: readonly ProviderTextConnection[]) {
  const keys = configs.map((config) => Redacted.value(config.key))
  if (keys.some((key) => !key.trim() || /[\r\n]/.test(key))) throw invalid()
  for (const config of configs) {
    const url = URL.parse(config.endpoint)
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        !url.pathname.endsWith("/chat/completions") || exposesCodeKey(config.endpoint, keys) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(config.provider) || exposesCodeKey(config.provider, keys) ||
        (config.currency && (!/^[A-Z]{3}$/.test(config.currency) || exposesCodeKey(config.currency, keys)))) throw invalid()
    if ("model" in config && (!isModel(config.model) || exposesCodeKey(config.model, keys))) throw invalid()
  }
}

/** Pin role order, destinations and effective wire options. Credential rotation alone preserves the digest. */
export function rolePin(
  source: ProviderTextConnection & Partial<Pick<ProviderTextConfig, "model" | "responseFormat">>,
  connections: CodeConnections,
  route: Pick<CodeRoute, "models" | "manual" | "responseFormat">,
) {
  const roleProviders = {
    decision: source.provider,
    developer: connections.developer?.provider ?? source.provider,
    reviewer: connections.reviewer?.provider ?? source.provider,
  }
  const destinations = (["decision", ...roles] as const).map((role) => {
    const override = role === "decision" ? undefined : connections[role]
    const config = override ?? source
    const format = override ? override.responseFormat : route.responseFormat
    return [
      role, !!override, config.provider, config.endpoint, config.model, config.responseFormat, route.models[role],
      route.manual?.[role] ? null : format, config.reasoningFormat, config.currency,
    ]
  })
  return { roleProviders, connectionId: createHash("sha256").update(JSON.stringify(destinations)).digest("hex") }
}
