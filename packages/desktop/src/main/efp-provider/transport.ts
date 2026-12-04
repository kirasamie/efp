import {
  type ProviderFailure,
  type ProviderModel,
  ProviderModelCapability,
  ProviderModelModality,
  ProviderModelReasoningEffort,
  ProviderModelType,
} from "@opencode/schema/efp-desktop-provider"
import { randomUUID } from "node:crypto"
import { Effect, Option, Redacted, Schema } from "effect"

type Fetch = (url: string, init: RequestInit) => Promise<Response>

const maxBodyBytes = 2 * 1024 * 1024
const maxCatalogBytes = 4 * 1024 * 1024

/** Validates the catalog envelope while tolerating provider-specific extra fields. */
const CatalogReply = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        type: Schema.optionalKey(Schema.Unknown),
        architecture: Schema.optionalKey(Schema.Unknown),
        top_provider: Schema.optionalKey(Schema.Unknown),
        supported_parameters: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  }),
)

/** Validates only the completion response fields needed to identify a working key. */
const ProbeReply = Schema.fromJsonString(
  Schema.Struct({
    choices: Schema.NonEmptyArray(Schema.Struct({ message: Schema.Struct({ role: Schema.Literal("assistant") }) })),
  }),
)

/** Reads the structured fields used by the synthetic tool round trip. */
const CalibrationReply = Schema.fromJsonString(Schema.Struct({
  choices: Schema.NonEmptyArray(Schema.Struct({
    message: Schema.Struct({
      role: Schema.Literal("assistant"),
      content: Schema.optionalKey(Schema.NullOr(Schema.String)),
      tool_calls: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({
        id: Schema.String,
        type: Schema.Literal("function"),
        function: Schema.Struct({ name: Schema.String, arguments: Schema.String }),
      })))),
    }),
  })),
}))

/** Requires the exact synthetic argument before returning a tool result. */
const CalibrationArguments = Schema.fromJsonString(Schema.Struct({ slot: Schema.Literal("demo") }))

/** Bounds the decompressed bytes consumed from the response stream. */
async function readBody(body: ReadableStream<Uint8Array> | null, maxBytes: number) {
  if (!body) return undefined

  const reader = body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > maxBytes) {
        void reader.cancel().catch(() => undefined)
        return undefined
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

/** Sends one deadline-bound request without redirects or upstream error text. */
const request = Effect.fnUntraced(function* (
  fetch: Fetch,
  url: string,
  unavailable: ProviderFailure,
  init: RequestInit,
  maxBytes = maxBodyBytes,
  classifyCalibrationRejection = false,
) {
  const response = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { ...init, redirect: "error", signal })
      if (response.ok) return { status: response.status, text: await readBody(response.body, maxBytes) }

      void response.body?.cancel().catch(() => undefined)
      return { status: response.status }
    },
    catch: () => unavailable,
  }).pipe(
    Effect.timeoutOrElse({
      duration: "12 seconds",
      orElse: () => Effect.fail<ProviderFailure>("timeout"),
    }),
  )
  if (response.status === 401 || response.status === 403) return yield* Effect.fail<ProviderFailure>("unauthorized")
  if (response.status === 429) return yield* Effect.fail<ProviderFailure>("rate-limited")
  if (classifyCalibrationRejection && [400, 404, 422].includes(response.status))
    return yield* Effect.fail<ProviderFailure>("calibration-no-match")
  if (response.text === undefined) return yield* Effect.fail(unavailable)
  return response.text
})

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))
const decodeType = Schema.decodeUnknownOption(ProviderModelType)
const decodeModality = Schema.decodeUnknownOption(ProviderModelModality)
const decodeStatus = Schema.decodeUnknownOption(ProviderModelCapability)
const decodeReasoningEffort = Schema.decodeUnknownOption(ProviderModelReasoningEffort)

/** Keeps only recognized catalog values without dropping a usable ID when metadata varies. */
function catalogValues<A>(value: unknown, decode: (input: unknown) => Option.Option<A>) {
  if (!Array.isArray(value)) return undefined
  const recognized = Array.from(new Set(value.flatMap((item) => Option.toArray(decode(item)))))
  return recognized.length ? recognized : undefined
}

/** Normalizes capability facts from nested and parameter-list catalog representations. */
function catalogFacts(item: (typeof CatalogReply.Type)["data"][number]): ProviderModel {
  const architecture = Option.getOrUndefined(decodeRecord(item.architecture))
  const inputModalities = catalogValues(architecture?.input_modalities, decodeModality)
  const outputModalities = catalogValues(architecture?.output_modalities, decodeModality)
  const provider = Option.getOrUndefined(decodeRecord(item.top_provider))
  const facts = Option.getOrUndefined(decodeRecord(provider?.capabilities))
  const declaredTools = Option.getOrUndefined(
    decodeRecord(facts?.tools).pipe(Option.flatMap((fact) => decodeStatus(fact.status))),
  )
  const parameterTools = Array.isArray(item.supported_parameters) && item.supported_parameters.includes("tools")
  // An explicit capability status takes priority over a broader list of accepted parameters.
  const tools = declaredTools ?? (facts?.tools === undefined && parameterTools ? "supported" : undefined)
  const declaredType = Option.getOrUndefined(decodeType(item.type))
  const type = declaredType ?? (
    item.type === undefined && parameterTools && inputModalities?.includes("text") && outputModalities?.includes("text")
      ? "chat"
      : undefined
  )
  const jsonSchemaStrict = Option.getOrUndefined(
    decodeRecord(facts?.json_schema_strict).pipe(Option.flatMap((fact) => decodeStatus(fact.status))),
  )
  const reasoning = Option.getOrUndefined(decodeRecord(facts?.reasoning_effort))
  const reasoningEffort = Option.getOrUndefined(decodeStatus(reasoning?.status))
  const reasoningEffortValues =
    reasoningEffort === "supported" ? catalogValues(reasoning?.values, decodeReasoningEffort) : undefined
  return {
    id: item.id,
    ...(type ? { type } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(tools || jsonSchemaStrict || reasoningEffort
      ? {
          capabilities: {
            ...(tools ? { tools } : {}),
            ...(jsonSchemaStrict ? { jsonSchemaStrict } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(reasoningEffortValues ? { reasoningEffortValues } : {}),
          },
        }
      : {}),
  }
}

/** Lists unique model IDs and declared facts using the saved endpoint and its authorization policy. */
export const catalogModels = Effect.fnUntraced(function* (
  fetch: Fetch,
  endpoint: string,
  key: Redacted.Redacted<string> | undefined,
) {
  const secret = key === undefined ? undefined : Redacted.value(key)
  const text = yield* request(
    fetch,
    endpoint,
    "catalog-unavailable",
    { method: "GET", headers: secret === undefined ? {} : { Authorization: "Bearer " + secret } },
    maxCatalogBytes,
  )
  const reply = yield* Schema.decodeUnknownEffect(CatalogReply)(text).pipe(
    Effect.mapError((): ProviderFailure => "catalog-unavailable"),
  )
  const models = new Map<string, ProviderModel>()
  for (const item of reply.data) {
    if (!/^[!-~]{1,256}$/.test(item.id) || (secret !== undefined && item.id.includes(secret)))
      continue
    const facts = catalogFacts(item)
    const previous = models.get(item.id)
    // Keep a conflicted ID usable in Manual while withholding facts that could admit it to Auto.
    models.set(item.id, previous && JSON.stringify(previous) !== JSON.stringify(facts) ? { id: item.id } : facts)
  }
  return Array.from(models.values())
})

/** Checks a saved credential with one fixed message and a four-token output cap. */
export const probeModel = Effect.fnUntraced(function* (
  fetch: Fetch,
  baseUrl: string,
  key: Redacted.Redacted<string>,
  modelId: string,
) {
  const text = yield* request(fetch, baseUrl + "/chat/completions", "request-failed", {
    method: "POST",
    headers: { Authorization: "Bearer " + Redacted.value(key), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: "Reply OK." }],
      max_tokens: 4,
      stream: false,
    }),
  })
  yield* Schema.decodeUnknownEffect(ProbeReply)(text).pipe(Effect.mapError((): ProviderFailure => "request-failed"))
})

/** Verifies tool selection, argument validation and consumption of a synthetic tool result. */
export const calibrateToolModel = Effect.fnUntraced(function* (
  fetch: Fetch,
  baseUrl: string,
  key: Redacted.Redacted<string>,
  modelId: string,
) {
  const tool = {
    type: "function",
    function: {
      name: "read_calibration_value",
      description: "Read a synthetic calibration value.",
      parameters: {
        type: "object",
        properties: { slot: { type: "string", enum: ["demo"] } },
        required: ["slot"],
        additionalProperties: false,
      },
    },
  }
  const user = { role: "user", content: "Use read_calibration_value with slot demo. After the tool replies, return its value verbatim." }
  /** Sends a probe through the same bounded transport used by the saved connection. */
  const send = Effect.fnUntraced(function* (messages: readonly object[], toolChoice: "auto" | "none") {
    const text = yield* request(fetch, baseUrl + "/chat/completions", "request-failed", {
      method: "POST",
      headers: { Authorization: "Bearer " + Redacted.value(key), "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId, messages, tools: [tool], tool_choice: toolChoice, max_tokens: 256, stream: false }),
    }, maxBodyBytes, true)
    const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(CalibrationReply)(text))
    return decoded?.choices[0].message
  })
  const first = yield* send([user], "auto")
  const call = first?.tool_calls?.[0]
  if (
    first?.tool_calls?.length !== 1 || !call || !/^[a-zA-Z0-9_-]{1,128}$/.test(call.id) ||
    call.id.includes(Redacted.value(key)) || call.function.name !== tool.function.name ||
    Option.isNone(Schema.decodeUnknownOption(CalibrationArguments, { onExcessProperty: "error" })(call.function.arguments))
  ) return false

  const value = randomUUID()
  const second = yield* send([
    user,
    {
      role: "assistant", content: null, tool_calls: [{
        id: call.id, type: "function", function: { name: tool.function.name, arguments: JSON.stringify({ slot: "demo" }) },
      }],
    },
    { role: "tool", tool_call_id: call.id, content: value },
  ], "none")
  return second?.content?.trim() === value && !second.tool_calls?.length
})
