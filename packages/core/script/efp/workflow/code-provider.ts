import { Effect, Option, Redacted, Schema } from "effect"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ManualModels, type CodeEffort, type CodeReceipt, type CodeRoute, type ModelSelection } from "./code-receipt"
import { exposesCodeKey, rolePin, type CodeConnections } from "./code-connections"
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
  if (typeof value !== "number" && (typeof value !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))) return undefined
  const amount = Number(value)
  return Number.isFinite(amount) && amount >= 0 ? amount / (perMillion === undefined ? 1 : 1_000_000) : undefined
}

/** Selects a priced text model, prioritizing catalog evidence for structured replies. */
export const resolveCodeModel = Effect.fnUntraced(function* (
  configured: ProviderTextConfig | undefined,
  connection: ProviderTextConnection | undefined,
  transport?: ProviderTextOptions,
  excluded: ManualModels = [],
  replacement?: { current: string; format: CodeReceipt["responseFormat"] },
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
    const inputs = field(row.architecture, "input_modalities")
    const maximum = field(row.top_provider, "max_completion_tokens") ?? row.max_output_tokens
    const inputPrice = price(row, "prompt")
    const outputPrice = price(row, "completion")
    if (
      typeof row.id !== "string" || !safeModel.test(row.id) || row.id.includes(Redacted.value(connection.key)) ||
      excluded.some((entry) => entry.id === row.id) ||
      (row.type !== "chat" && !(Array.isArray(outputs) && outputs.includes("text"))) ||
      (row.type !== undefined && row.type !== "chat") ||
      (outputs !== undefined && (!Array.isArray(outputs) || !outputs.includes("text"))) ||
      (inputs !== undefined && (!Array.isArray(inputs) || !inputs.includes("text"))) ||
      (maximum != null && (!Number.isSafeInteger(maximum) || Number(maximum) < 6_000)) ||
      inputPrice === undefined || outputPrice === undefined
    ) return []
    const strict = field(field(field(field(row, "top_provider"), "capabilities"), "json_schema_strict"), "status")
    const parameters = row.supported_parameters
    const structured = strict === "supported" || Array.isArray(parameters) && parameters.includes("structured_outputs")
    const jsonObject = Array.isArray(parameters) && parameters.includes("response_format")
    const format = strict === "rejected" || strict === "ignored" ? -1 : structured ? 2 : jsonObject ? 1 : 0
    // A replacement must support the format pinned for all roles. Never reselect the failed ID.
    if (replacement && (row.id === replacement.current || format < 1 ||
        (replacement.format === "json_schema" && !structured) ||
        (replacement.format === "json_object" && !jsonObject))) return []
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
/** Preserve the destination fingerprint used by existing single-provider attempts. */
export function connectionId(config: ProviderTextConnection) {
  return createHash("sha256").update(JSON.stringify([config.provider, config.endpoint])).digest("hex")
}

/** Preserve the legacy single-destination digest. Multi-provider attempts also pin models and wire options. */
function pin(config: ProviderTextConnection, route: Pick<CodeRoute, "models" | "manual" | "responseFormat">,
  connections?: CodeConnections): Pick<CodeRoute, "connectionId" | "roleProviders"> | undefined {
  const keys = [config, connections?.developer, connections?.reviewer].flatMap((item) => item ? [Redacted.value(item.key)] : [])
  if (roles.some((role) => !route.models[role] || exposesCodeKey(route.models[role], keys))) return
  if (!connections) return { connectionId: connectionId(config) }
  for (const role of ["developer", "reviewer"] as const) {
    const override = connections[role]
    if (override && (route.manual?.[role] || override.model !== route.models[role])) return
  }
  return rolePin(config, connections, route)
}

/** Rebuild the saved route without catalog requests, including when opening a separate audit. */
export function savedRoute(config: ProviderTextConnection | undefined, previous: CodeReceipt, allowed: ManualModels,
  connections?: CodeConnections) {
  if (!config || !previous.models ||
      Object.values(previous.manual ?? {}).some((id) => !allowed.some((row) => row.id === id))) return
  const saved = pin(config, { models: previous.models, manual: previous.manual, responseFormat: previous.responseFormat }, connections)
  if (!saved || saved.connectionId !== previous.connectionId ||
      roles.some((role) => saved.roleProviders?.[role] !== previous.roleProviders?.[role])) return
  return { ...config, model: previous.models.decision, responseFormat: previous.responseFormat }
}

/** A rejected answer can be attributed only to a role that actually attempted the corresponding step. */
export function failedCodeRole(receipt: CodeReceipt): keyof ModelSelection | undefined {
  if (receipt.status !== "failed" || receipt.retryAllowed === false || !receipt.models) return
  const usage = receipt.phaseUsage
  if (receipt.failure === "review-unavailable" && usage?.reviewing?.totalAttempts) return "reviewer"
  if (receipt.failure === "analysis-unavailable" && usage?.analysing?.totalAttempts) return "decision"
  if (receipt.failure !== "invalid-proposal" && receipt.failure !== "no-changes") return
  if (usage?.reviewing?.totalAttempts) return receipt.failure === "invalid-proposal" ? "reviewer" : undefined
  if (usage?.editing?.totalAttempts) return "developer"
  if (usage?.analysing?.totalAttempts) return "decision"
}

/** Restrict replacement to a new attempt on the same connection, never a pinned server or manual route. */
export function replacementTarget(parent: CodeReceipt, connection: ProviderTextConnection, allowed: ManualModels) {
  const role = failedCodeRole(parent)
  if (!role || parent.roleProviders || parent.batch || !parent.models || parent.profile !== "opencode-v2" || parent.effort !== "standard" ||
      parent.connectionId !== connectionId(connection) || Object.keys(parent.manual ?? {}).length) return
  const current = parent.models[role]
  if (roles.some((key) => parent.models?.[key] !== current) || allowed.some((row) => row.id === current) ||
      current.includes(Redacted.value(connection.key))) return
  return { role, current, format: parent.responseFormat, models: parent.models }
}

/** Rebuild the proposed route from server state on both preview and confirmation. No generation here. */
export const replacementRoute = Effect.fnUntraced(function* (
  target: NonNullable<ReturnType<typeof replacementTarget>>, connection: ProviderTextConnection,
  allowed: ManualModels, transport?: ProviderTextOptions,
) {
  const other = yield* resolveCodeModel(undefined, connection, transport, allowed, target)
  if (!other) return
  const models = { ...target.models, [target.role]: other.model }
  const route: CodeRoute = {
    providerId: connection.provider, modelId: models.decision, models, effort: "standard",
    responseFormat: target.format, connectionId: connectionId(connection),
  }
  return {
    suggestion: { role: target.role, previous: target.current, model: other.model },
    config: { ...connection, model: models.decision, responseFormat: target.format },
    route,
  }
})

/** A configured profile is authoritative. Never fall back to another provider or a higher tier. */
export const resolveCodeRoute = Effect.fnUntraced(function* (
  task: string, configured: ProviderTextConfig | undefined, connection: ProviderTextConnection | undefined,
  transport: ProviderTextOptions | undefined, allowed: ManualModels, manual: ModelSelection = {},
  effort: CodeEffort = "standard", connections?: CodeConnections, batch?: CodeReceipt["batch"],
) {
  const source = configured ?? connection
  if (!source || (manual.developer && connections?.developer) || (manual.reviewer && connections?.reviewer) ||
      Object.values(manual).some((id) => !allowed.some((row) => row.id === id))) return
  const routing = yield* RoutingService
  const catalog = yield* routing.catalog()
  if (effort !== "standard" && catalog.status !== "ready") return
  const assignments: Record<string, string> = {}
  const substitutions = new Set<keyof ModelSelection>()
  let responseFormat: ProviderTextConfig["responseFormat"]
  if (!manual.decision || !(manual.developer || connections?.developer) || !(manual.reviewer || connections?.reviewer)) {
    if (catalog.status === "unconfigured") {
      const auto = yield* resolveCodeModel(configured, connection, transport, allowed)
      if (!auto || allowed.some((row) => row.id === auto.model)) return
      for (const role of roles) assignments[role] = auto.model
      responseFormat = auto.responseFormat
    } else {
      const fixed = roles.filter((role) => {
        if (role === "developer" && effort === "low" && !manual.decision) return false
        return manual[role] || (role !== "decision" && connections?.[role])
      })
      const plan = yield* routing.preview({ task, selection: { mode: "auto", effort } }, fixed,
        { manualOnly: allowed.map(({ id }) => id), batch: !!batch })
      if (plan.kind !== "planned") return
      for (const { role, model, fallback } of plan.steps) {
        if (model && model.providerId === source.provider && safeModel.test(model.modelId) &&
          !allowed.some((row) => row.id === model.modelId)) assignments[role] = model.modelId
        if (fallback && (role === "decision" || role === "developer" || role === "reviewer")) substitutions.add(role)
      }
      // Low has no separate planning allocation. Keep the two admission steps on its developer model.
      if (effort === "low") {
        assignments.decision = assignments.developer
        if (substitutions.has("developer") && !manual.decision) substitutions.add("decision")
        if (manual.developer || connections?.developer) substitutions.delete("developer")
      }
    }
  }
  const models = {
    decision: manual.decision ?? assignments.decision,
    developer: connections?.developer?.model ?? manual.developer ?? assignments.developer,
    reviewer: connections?.reviewer?.model ?? manual.reviewer ?? assignments.reviewer,
  }
  const pinned = pin(source, { models, manual, responseFormat }, connections)
  if (!pinned) return
  const route: CodeRoute = {
    providerId: source.provider, modelId: models.decision, models, manual, effort, responseFormat, ...pinned,
    ...(substitutions.size && { substitutions: [...substitutions] }),
  }
  return { config: { ...source, model: models.decision, responseFormat }, route }
})
