import { Context, Effect, Layer, Redacted, Schema, type Duration } from "effect"

const maxCompletionTokens = 64
const maxResponseBytes = 64 * 1024

/** Allows a response body to use the provider deadline while bounding its decoded size. */
async function readCompletionBody(body: ReadableStream<Uint8Array> | null) {
  if (!body) return undefined

  const reader = body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > maxResponseBytes) {
        void reader.cancel().catch(() => undefined)
        return undefined
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

/** Decodes the text and optional usage returned by a compatible provider. */
const Completion = Schema.fromJsonString(
  Schema.Struct({
    choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) })),
    usage: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          prompt_tokens: Schema.Natural,
          completion_tokens: Schema.Natural,
          total_tokens: Schema.Natural.check(Schema.isLessThanOrEqualTo(Math.floor(Number.MAX_SAFE_INTEGER / 8))),
          prompt_tokens_details: Schema.optionalKey(Schema.NullOr(Schema.Struct({ cached_tokens: Schema.optionalKey(Schema.Natural) }))),
          cost: Schema.optionalKey(Schema.Unknown),
          cost_rub: Schema.optionalKey(Schema.Unknown),
        }).check(Schema.makeFilter((usage) => usage.prompt_tokens + usage.completion_tokens === usage.total_tokens)),
      ),
    ),
  }),
)
const decodeCompletion = Schema.decodeUnknownEffect(Completion)

/** Supported encodings for the optional reasoning parameter on the wire. */
const ReasoningFormat = Schema.Literals(["none", "flat", "nested"])

/** Binds a server-owned connection to one trusted endpoint and redacted credential. */
export interface ProviderTextConnection {
  readonly provider: string
  readonly endpoint: string
  readonly key: Redacted.Redacted<string>
  readonly reasoningFormat?: typeof ReasoningFormat.Type
  readonly currency?: string
}

/** Adds the exact legacy probe model to the trusted connection. */
export interface ProviderTextConfig extends ProviderTextConnection {
  readonly model: string
  /** Selected by a catalog capability or an operator for a specific model. */
  readonly responseFormat?: "json_schema" | "json_object"
}

/** Supplies trusted instructions and a bounded output for an exact role model. */
export interface ProviderTextGeneration {
  readonly system?: string
  /** The trusted role contract. Validate again locally even with constrained generation. */
  readonly output?: Schema.Constraint
  readonly maxTokens?: number
  readonly reasoning?: "low" | "medium" | "high"
}

/** Keeps transport diagnostics free of upstream payloads and credentials. */
export class ProviderTextError extends Schema.TaggedError<ProviderTextError>()("ProviderTextError", {
  code: Schema.Literals([
    "provider-unconfigured",
    "provider-auth",
    "provider-rate-limit",
    "provider-reasoning-unsupported",
    "provider-timeout",
    "provider-unavailable",
    "provider-invalid-response",
  ]),
}) {}

/** Completion data and provider-reported token counts, when available. */
export interface ProviderTextResult {
  readonly text: string
  readonly usage: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly totalTokens: number
    readonly cachedTokens?: number
    readonly cost?: number
    readonly currency?: string
  } | null
}

/** Makes one OpenAI-compatible text completion request. */
export class ProviderText extends Context.Service<
  ProviderText,
  {
    /** Generates text for a server-selected model using the supplied input. */
    readonly generate: (
      input: string,
      generation?: ProviderTextGeneration,
    ) => Effect.Effect<ProviderTextResult, ProviderTextError>
  }
>()("EFP/ProviderText") {}

/** Allows offline transport and deadline control in tests. */
export interface ProviderTextOptions {
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
  readonly timeout?: Duration.Input
}

/** Reads the endpoint and key independently of model selection. */
export function readProviderTextConnection(
  env: Readonly<Record<string, string | undefined>>,
): ProviderTextConnection | undefined {
  const provider = env.AI_API_PROVIDER?.trim().toLowerCase()
  const key = env.AI_API_KEY?.trim()
  const baseUrl = env.AI_API_BASE_URL?.trim()
  const reasoningFormat = env.AI_API_REASONING_FORMAT?.trim() || "none"
  const currency = env.AI_API_CURRENCY?.trim().toUpperCase()
  const responseFormat = env.AI_API_RESPONSE_FORMAT?.trim()
  if (responseFormat && (!env.AI_MODEL_ID?.trim() || (responseFormat !== "json_schema" && responseFormat !== "json_object"))) return
  if (currency && !/^[A-Z]{3}$/.test(currency)) return
  if (!provider || !key || !baseUrl || !Schema.is(ReasoningFormat)(reasoningFormat)) return

  const endpoint = URL.parse(baseUrl)
  if (
    !endpoint ||
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    return
  }

  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/chat/completions`
  return { provider, endpoint: endpoint.href, key: Redacted.make(key), reasoningFormat, ...(currency && { currency }) }
}

/** Supplies the explicit model used by the standalone provider probe. */
export function readProviderTextConfig(
  env: Readonly<Record<string, string | undefined>>,
): ProviderTextConfig | undefined {
  const connection = readProviderTextConnection(env)
  const model = env.AI_MODEL_ID?.trim()
  const responseFormat = env.AI_API_RESPONSE_FORMAT?.trim()
  if (!connection || !model) return
  if (responseFormat === "json_schema" || responseFormat === "json_object") return { ...connection, model, responseFormat }
  return { ...connection, model }
}

const validCost = Schema.is(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))

/** Ignore unsupported optional measurements. Only the explicit ruble field carries its own unit. */
function measurements(usage: NonNullable<typeof Completion.Type["usage"]>, currency?: string) {
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens
  const price = validCost(usage.cost_rub) ? { cost: usage.cost_rub, currency: "RUB" }
    : currency && validCost(usage.cost) ? { cost: usage.cost, currency } : undefined
  return {
    inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, totalTokens: usage.total_tokens,
    ...(cachedTokens !== undefined && { cachedTokens }),
    ...price,
  }
}

/** Creates an interruptible request to one configured provider and timeout. */
export function makeProviderText(config?: ProviderTextConfig, options: ProviderTextOptions = {}) {
  const request = options.fetch ?? fetch
  const timeout = options.timeout ?? "30 seconds"

  const generate = Effect.fnUntraced(function* (input: string, generation: ProviderTextGeneration = {}) {
    if (!config) return yield* new ProviderTextError({ code: "provider-unconfigured" })
    const key = Redacted.value(config.key)
    if (input.includes(key)) return yield* new ProviderTextError({ code: "provider-invalid-response" })
    const reasoning = generation.reasoning
    if (reasoning && (!config.reasoningFormat || config.reasoningFormat === "none")) {
      return yield* new ProviderTextError({ code: "provider-reasoning-unsupported" })
    }
    const reasoningParameters =
      reasoning && config.reasoningFormat === "nested"
        ? { reasoning: { effort: reasoning } }
        : reasoning && config.reasoningFormat === "flat"
          ? { reasoning_effort: reasoning }
          : {}

    const format = !generation.output || !config.responseFormat ? undefined
      : config.responseFormat === "json_object" ? { type: "json_object" }
      : {
          type: "json_schema",
          json_schema: {
            name: "workflow_response", strict: true,
            schema: Schema.toJsonSchemaDocument(generation.output, {
              onExcessProperty: "error", referencePolicy: () => undefined,
            }).schema,
          },
        }
    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const reply = await request(config.endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: config.model,
            messages: [
              ...(generation.system ? [{ role: "system", content: generation.system }] : []),
              { role: "user", content: input },
            ],
            ...(generation.maxTokens === undefined
              ? { max_tokens: maxCompletionTokens }
              : { max_completion_tokens: generation.maxTokens }),
            ...reasoningParameters,
            ...(format && { response_format: format }),
            stream: false,
          }),
          signal,
        })

        if (reply.ok) return { ok: true as const, body: await readCompletionBody(reply.body) }

        void reply.body?.cancel().catch(() => undefined)
        return { ok: false as const, status: reply.status }
      },
      catch: () => new ProviderTextError({ code: "provider-unavailable" }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(new ProviderTextError({ code: "provider-timeout" })),
      }),
    )

    if (!response.ok) {
      if (response.status === 401 || response.status === 403)
        return yield* new ProviderTextError({ code: "provider-auth" })
      if (response.status === 429) return yield* new ProviderTextError({ code: "provider-rate-limit" })
      return yield* new ProviderTextError({ code: "provider-unavailable" })
    }

    const completion = yield* decodeCompletion(response.body).pipe(
      Effect.mapError(() => new ProviderTextError({ code: "provider-invalid-response" })),
    )
    const text = completion.choices[0]?.message.content
    if (!text?.trim() || text.includes(key)) return yield* new ProviderTextError({ code: "provider-invalid-response" })

    const usage = completion.usage
    if (usage && (usage.prompt_tokens_details?.cached_tokens ?? 0) > usage.prompt_tokens)
      return yield* new ProviderTextError({ code: "provider-invalid-response" })
    return {
      text,
      usage: usage ? measurements(usage, config.currency) : null,
    }
  })

  return ProviderText.of({ generate })
}

/** Provides the standalone probe with its own configured model. */
export function providerTextLayer(config?: ProviderTextConfig, options: ProviderTextOptions = {}) {
  return Layer.succeed(ProviderText, makeProviderText(config, options))
}
