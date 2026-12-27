import { Effect, Option, Redacted, Schema } from "effect"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ManualModels, type CodeEffort, type CodeReceipt, type CodeRoute, type ModelSelection } from "./code-receipt"
import { RoutingService } from "./routing-service"
import type { ProviderTextConfig, ProviderTextConnection, ProviderTextOptions } from "./provider-text"

const Catalog = Schema.Struct({ data: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })
const decodeCatalog = Schema.decodeUnknownOption(Catalog)
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))
const safeModel = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/

/** Reflects optional provider-specific metadata without trusting its shape. */
function field(value: unknown, key: string): unknown {
  return Option.getOrUndefined(decodeRecord(value))?.[key]
}

/** Normalizes published text prices to a per-token amount for same-catalog ranking. */
function price(row: unknown, name: "prompt" | "completion") {
  const top = field(field(row, "top_provider"), "pricing")
  const perMillion = field(top, name + "_per_million")
  const value = perMillion ?? field(field(row, "pricing"), name)
  if ((typeof value !== "string" && typeof value !== "number") || value === "") return undefined
  const amount = Number(value)
  return Number.isFinite(amount) && amount >= 0 ? amount / (perMillion === undefined ? 1 : 1_000_000) : undefined
}

/** Selects a priced text model, prioritizing catalog evidence for structured replies. */
export const resolveCodeModel = Effect.fnUntraced(function* (
  configured: ProviderTextConfig | undefined,
  connection: ProviderTextConnection | undefined,
  transport?: ProviderTextOptions,
  excluded: ManualModels = [],
) {
  if (configured && safeModel.test(configured.model)) return configured
  if (!connection) return undefined
  const catalog = yield* Effect.tryPromise({
    try: async (signal) => {
      const url = new URL(connection.endpoint)
      url.pathname = url.pathname.replace(/\/chat\/completions$/, "/models")
      const response = await (transport?.fetch ?? fetch)(url.href, {
        signal, redirect: "error", headers: { Authorization: "Bearer " + Redacted.value(connection.key) },
      })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        return undefined
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let raw = ""
      let bytes = 0
      try {
        while (true) {
          const part = await reader.read()
          if (part.done) return JSON.parse(raw + decoder.decode()) as unknown
          bytes += part.value.byteLength
          if (bytes > 4 * 1024 * 1024) {
            void reader.cancel()
            return undefined
          }
          raw += decoder.decode(part.value, { stream: true })
        }
      } finally {
        reader.releaseLock()
      }
    },
    catch: () => undefined,
  }).pipe(Effect.timeoutOrElse({ duration: "12 seconds", orElse: () => Effect.succeed(undefined) }), Effect.orElseSucceed(() => undefined))
  const rows = Option.getOrUndefined(decodeCatalog(catalog))?.data ?? []
  const candidates = rows.flatMap((row) => {
    const outputs = field(row.architecture, "output_modalities")
    const inputPrice = price(row, "prompt")
    const outputPrice = price(row, "completion")
    if (
      typeof row.id !== "string" || !safeModel.test(row.id) || row.id.includes(Redacted.value(connection.key)) ||
      excluded.some((entry) => entry.id === row.id) ||
      (row.type !== "chat" && !(Array.isArray(outputs) && outputs.includes("text"))) ||
      inputPrice === undefined || outputPrice === undefined
    ) return []
    const strict = field(field(field(field(row, "top_provider"), "capabilities"), "json_schema_strict"), "status")
    const parameters = row.supported_parameters
    const structured = strict === "supported" || Array.isArray(parameters) && parameters.includes("structured_outputs")
    const jsonObject = Array.isArray(parameters) && parameters.includes("response_format")
    const format = strict === "rejected" || strict === "ignored" ? -1 : structured ? 2 : jsonObject ? 1 : 0
    return [{ id: row.id, format, predicted: inputPrice * 8_000 + outputPrice * 6_000 }]
  }).sort((a, b) => b.format - a.format || a.predicted - b.predicted || a.id.localeCompare(b.id))
  const selected = candidates[0]
  if (!selected) return undefined
  const responseFormat: ProviderTextConfig["responseFormat"] = selected.format === 2 ? "json_schema"
    : selected.format === 1 ? "json_object" : undefined
  return { ...connection, model: selected.id, ...(responseFormat && { responseFormat }) }
})

/** Operator configuration lives outside the repository. Never accept a path or endpoint from the browser. */
export function readManualModels(root?: string): ManualModels {
  if (!root) return []
  const file = join(root, ".local", "workflow-models.json")
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > 16384) return []
    const { manual } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ manual: ManualModels })),
      { onExcessProperty: "error" })(readFileSync(file, "utf8"))
    return new Set(manual.map((row) => row.id)).size === manual.length ? manual : []
  } catch {
    return []
  }
}

const roles = ["decision", "developer", "reviewer"] as const
export function connectionId(config: ProviderTextConnection) {
  return createHash("sha256").update(JSON.stringify([config.provider, config.endpoint])).digest("hex")
}

/** Resume with the exact IDs and endpoint. Changing credentials is allowed, changing the destination is not. */
export function savedRoute(config: ProviderTextConnection | undefined, previous: CodeReceipt, allowed: ManualModels) {
  if (!config || !previous.models || connectionId(config) !== previous.connectionId ||
    Object.values(previous.manual ?? {}).some((id) => !allowed.some((row) => row.id === id))) return
  return { ...config, model: previous.models.decision, responseFormat: previous.responseFormat }
}

/** A configured profile is authoritative. Never fall back to another provider or a higher tier. */
export const resolveCodeRoute = Effect.fnUntraced(function* (
  task: string, configured: ProviderTextConfig | undefined, connection: ProviderTextConnection | undefined,
  transport: ProviderTextOptions | undefined, allowed: ManualModels, manual: ModelSelection = {},
  effort: CodeEffort = "standard",
) {
  const source = configured ?? connection
  if (!source || Object.values(manual).some((id) => !allowed.some((row) => row.id === id))) return
  const routing = yield* RoutingService
  const catalog = yield* routing.catalog()
  if (effort !== "standard" && catalog.status !== "ready") return
  const assignments: Record<string, string> = {}
  let responseFormat: ProviderTextConfig["responseFormat"]
  if (roles.some((role) => !manual[role])) {
    if (catalog.status === "unconfigured") {
      const auto = yield* resolveCodeModel(configured, connection, transport, allowed)
      if (!auto || allowed.some((row) => row.id === auto.model)) return
      for (const role of roles) assignments[role] = auto.model
      responseFormat = auto.responseFormat
    } else {
      const plan = yield* routing.preview({ task, selection: { mode: "auto", effort } })
      if (plan.kind !== "planned") return
      for (const { role, model } of plan.steps) {
        if (model && model.providerId === source.provider && safeModel.test(model.modelId) &&
          !allowed.some((row) => row.id === model.modelId)) assignments[role] = model.modelId
      }
      // Low has no separate planning allocation. Keep the two admission steps on its developer model.
      if (effort === "low") assignments.decision = assignments.developer
    }
  }
  const models = {
    decision: manual.decision ?? assignments.decision,
    developer: manual.developer ?? assignments.developer,
    reviewer: manual.reviewer ?? assignments.reviewer,
  }
  if (roles.some((role) => !models[role] || models[role].includes(Redacted.value(source.key)))) return
  const route: CodeRoute = {
    providerId: source.provider, modelId: models.decision, models, manual, effort, responseFormat, connectionId: connectionId(source),
  }
  return { config: { ...source, model: models.decision, responseFormat }, route }
})
