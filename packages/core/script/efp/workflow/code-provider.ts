import { Effect, Option, Redacted, Schema } from "effect"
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
  const model = candidates[0]?.id
  return model ? { ...connection, model } : undefined
})
