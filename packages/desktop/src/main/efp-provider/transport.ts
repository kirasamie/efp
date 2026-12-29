import {
  type ProviderFailure,
  type ProviderModel,
  ProviderModelCapability,
  ProviderModelModality,
  ProviderModelReasoningEffort,
  ProviderModelType,
} from "@opencode/schema/efp-desktop-provider"
import { Effect, Option, Redacted, Schema, type Types } from "effect"
import { calibrateEffort, type EffortProbeRequest } from "./effort-probe"

type Fetch = (url: string, init: RequestInit) => Promise<Response>

const maxBodyBytes = 2 * 1024 * 1024

const maxCatalogBytes = 4 * 1024 * 1024

/** Validate each catalog entry independently so one broken item cannot hide usable IDs. */
const CatalogEntry = Schema.Struct({
  id: Schema.String,
  type: Schema.optionalKey(Schema.Unknown),
  model_spec: Schema.optionalKey(Schema.Unknown),
  uncensored: Schema.optionalKey(Schema.Unknown),
  offline: Schema.optionalKey(Schema.Unknown),
  architecture: Schema.optionalKey(Schema.Unknown),
  top_provider: Schema.optionalKey(Schema.Unknown),
  pricing: Schema.optionalKey(Schema.Unknown),
  supported_parameters: Schema.optionalKey(Schema.Unknown),
  context_length: Schema.optionalKey(Schema.Unknown),
  max_completion_tokens: Schema.optionalKey(Schema.Unknown),
})

const decodeEntry = Schema.decodeUnknownOption(CatalogEntry)

const CatalogReply = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Unknown) }))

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

const decodeArray = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))

const decodePrice = Schema.decodeUnknownOption(Schema.Union([Schema.String, Schema.Finite]))

const decodeCurrency = Schema.decodeUnknownOption(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)))

const decodeLimit = Schema.decodeUnknownOption(Schema.Int.check(Schema.isGreaterThan(0)))

const decodeModality = Schema.decodeUnknownOption(ProviderModelModality)

const decodeStatus = Schema.decodeUnknownOption(ProviderModelCapability)

const decodeReasoningEffort = Schema.decodeUnknownOption(ProviderModelReasoningEffort)

/** Normalizes catalog text pricing to a per-million-token representation. */
function textPrice(item: typeof CatalogEntry.Type): ProviderModel["textPrice"] {
  const top = Option.getOrUndefined(decodeRecord(item.top_provider))
  const perMillion = Option.getOrUndefined(decodeRecord(top?.pricing))
  const perToken = Option.getOrUndefined(decodeRecord(item.pricing))
  const source = perMillion ?? perToken
  const input = Option.getOrUndefined(decodePrice(perMillion ? source?.prompt_per_million : source?.prompt))
  const output = Option.getOrUndefined(decodePrice(perMillion ? source?.completion_per_million : source?.completion))

  if (input === undefined || output === undefined || !String(input).trim() || !String(output).trim()) return

  const scale = perMillion ? 1 : 1_000_000
  const inputPerMillion = Number(input) * scale
  const outputPerMillion = Number(output) * scale

  if (!Number.isFinite(inputPerMillion) || !Number.isFinite(outputPerMillion) || inputPerMillion < 0 || outputPerMillion < 0)
    return
  const currency = Option.getOrUndefined(decodeCurrency(source?.currency))

  return currency ? { inputPerMillion, outputPerMillion, currency } : { inputPerMillion, outputPerMillion }
}

/** Ignore unrecognized values while preserving the original catalog order. */
function catalogValues<T, A>(items: Option.Option<readonly T[]>, decode: (item: T) => Option.Option<A>) {
  if (Option.isNone(items)) return undefined

  const recognized = Array.from(new Set(items.value.flatMap((item) => Option.toArray(decode(item)))))

  return recognized.length ? recognized : undefined
}

/** Venice quotes input and output in USD per million, unlike per-token OpenAI-compatible catalogs. */
function venicePrice(spec: Record<string, unknown> | undefined): ProviderModel["textPrice"] {
  const prices = Option.getOrUndefined(decodeRecord(spec?.pricing))
  const input = Option.getOrUndefined(decodeRecord(prices?.input))?.usd
  const output = Option.getOrUndefined(decodeRecord(prices?.output))?.usd
  if (typeof input !== "number" || typeof output !== "number" ||
    !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return
  return { currency: "USD", inputPerMillion: input, outputPerMillion: output }
}

/** Normalizes capability facts from nested and parameter-list catalog representations. */
function catalogFacts(item: typeof CatalogEntry.Type): ProviderModel {
  const spec = item.type === "text" ? Option.getOrUndefined(decodeRecord(item.model_spec)) : undefined
  const capabilities = Option.getOrUndefined(decodeRecord(spec?.capabilities))
  const architecture = Option.getOrUndefined(decodeRecord(item.architecture))
  const inputModalities = catalogValues(decodeArray(architecture?.input_modalities), decodeModality) ??
    (spec && architecture?.input_modalities === undefined ? ["text" as const] : undefined)
  const outputModalities = catalogValues(decodeArray(architecture?.output_modalities), decodeModality) ??
    (spec && architecture?.output_modalities === undefined ? ["text" as const] : undefined)
  const provider = Option.getOrUndefined(decodeRecord(item.top_provider))
  const facts = Option.getOrUndefined(decodeRecord(provider?.capabilities))

  const declaredTools = Option.getOrUndefined(
    decodeRecord(facts?.tools).pipe(Option.flatMap((fact) => decodeStatus(fact.status))),
  )

  const parameterTools = Array.isArray(item.supported_parameters) && item.supported_parameters.includes("tools")
  // An explicit capability status takes priority over a broader list of accepted parameters.
  const tools = capabilities?.supportsFunctionCalling === false ? "rejected" : declaredTools ??
    (facts?.tools === undefined && (parameterTools || capabilities?.supportsFunctionCalling === true) ? "supported" : undefined)
  const declaredType = spec ? "chat" : Option.getOrUndefined(decodeType(item.type))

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
    reasoningEffort === "supported" ? catalogValues(decodeArray(reasoning?.values), decodeReasoningEffort) : undefined

  const price = venicePrice(spec) ?? textPrice(item)

  const contextLength = Option.getOrUndefined(decodeLimit(provider?.context_length)) ??
    Option.getOrUndefined(decodeLimit(item.context_length)) ??
    Option.getOrUndefined(decodeLimit(spec?.availableContextTokens))

  const maxCompletionTokens = Option.getOrUndefined(decodeLimit(provider?.max_completion_tokens)) ??
    Option.getOrUndefined(decodeLimit(item.max_completion_tokens)) ??
    Option.getOrUndefined(decodeLimit(spec?.maxCompletionTokens))

  const model: Types.Mutable<ProviderModel> = { id: item.id }
  const flags = [spec?.uncensored, item.uncensored].filter(flag => flag !== undefined)
  if (flags.length) model.uncensored = flags.every(flag => flag === true)
  if (spec?.offline !== undefined || item.offline !== undefined)
    model.offline = [spec?.offline, item.offline].some(flag => flag !== undefined && flag !== false)

  if (type) model.type = type

  if (inputModalities) model.inputModalities = inputModalities

  if (outputModalities) model.outputModalities = outputModalities

  if (price) model.textPrice = price

  if (tools || jsonSchemaStrict || reasoningEffort) {
    const capabilities: Types.Mutable<NonNullable<ProviderModel["capabilities"]>> = {}

    if (tools) capabilities.tools = tools

    if (jsonSchemaStrict) capabilities.jsonSchemaStrict = jsonSchemaStrict

    if (reasoningEffort) capabilities.reasoningEffort = reasoningEffort

    if (reasoningEffortValues) capabilities.reasoningEffortValues = reasoningEffortValues
    model.capabilities = capabilities
  }

  if (contextLength) model.contextLength = contextLength

  if (maxCompletionTokens) model.maxCompletionTokens = maxCompletionTokens

  return model
}

/** Catalog modalities and supported reasoning levels are sets. Preserve their original display order. */
function catalogKey(model: ProviderModel) {
  return JSON.stringify({
    ...model,
    inputModalities: model.inputModalities?.toSorted(),
    outputModalities: model.outputModalities?.toSorted(),
    capabilities: model.capabilities && {
      ...model.capabilities,
      reasoningEffortValues: model.capabilities.reasoningEffortValues?.toSorted(),
    },
  })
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

  for (const raw of reply.data) {
    const item = Option.getOrUndefined(decodeEntry(raw))

    if (!item) continue

    if (!/^[!-~]{1,256}$/.test(item.id) || (secret !== undefined && item.id.includes(secret)))
      continue
    const facts = catalogFacts(item)
    const previous = models.get(item.id)

    if (!previous) {
      models.set(item.id, facts)
    } else if (!previous.conflicting && catalogKey(previous) !== catalogKey(facts)) {
      // Keep a conflicted ID usable in Manual while withholding facts that could admit it to Auto.
      models.set(item.id, { id: item.id, conflicting: true })
    }
  }

  if (reply.data.length && !models.size) return yield* Effect.fail<ProviderFailure>("catalog-unavailable")

  return Array.from(models.values())
})

/** A keyless local request must omit the Authorization header entirely. */
export function completionHeaders(secret: string | undefined) {
  const headers = { "Content-Type": "application/json" }

  return secret === undefined ? headers : { ...headers, Authorization: "Bearer " + secret }
}

/** Checks a saved credential with one fixed message and a four-token output cap. */
export const probeModel = Effect.fnUntraced(function* (
  fetch: Fetch,
  baseUrl: string,
  key: Redacted.Redacted<string> | undefined,
  modelId: string,
) {
  const text = yield* request(fetch, baseUrl + "/chat/completions", "request-failed", {
    method: "POST",
    headers: completionHeaders(key && Redacted.value(key)),
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: "Reply OK." }],
      max_tokens: 4,
      stream: false,
    }),
  })

  yield* Schema.decodeUnknownEffect(ProbeReply)(text).pipe(Effect.mapError((): ProviderFailure => "request-failed"))
})

/** Executes the behavioral calibration ladder through the saved endpoint. */
export const calibrateCatalogModel = Effect.fnUntraced(function* (
  fetch: Fetch,
  baseUrl: string,
  key: Redacted.Redacted<string> | undefined,
  modelId: string,
) {
  const secret = key && Redacted.value(key)

  /** Sends a probe through the same bounded transport used by the saved connection. */
  const send = Effect.fnUntraced(function* (probe: EffortProbeRequest) {
    const text = yield* request(fetch, baseUrl + "/chat/completions", "request-failed", {
      method: "POST",
      headers: completionHeaders(secret),
      body: JSON.stringify({ model: modelId, ...probe, stream: false }),
    }, maxBodyBytes, true).pipe(Effect.catchIf(
      (failure) => failure === "calibration-no-match",
      () => Effect.succeed(undefined),
    ))

    if (text === undefined) return undefined
    const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(CalibrationReply)(text))

    return decoded?.choices[0].message
  })

  return yield* calibrateEffort(send, "high", (id) => secret === undefined || !id.includes(secret))
})
