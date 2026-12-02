import { Context, Effect, Layer, Redacted, Schema, type Duration } from "effect"

const polzaBaseUrl = "https://polza.ai/api/v1"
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
          total_tokens: Schema.Natural,
        }),
      ),
    ),
  }),
)
const decodeCompletion = Schema.decodeUnknownEffect(Completion)

/** Supplies a model and a trusted endpoint from the workflow server environment. */
export interface ProviderTextConfig {
  readonly provider: string
  readonly model: string
  readonly endpoint: string
  readonly key: Redacted.Redacted<string>
}

/** Keeps transport diagnostics free of upstream payloads and credentials. */
export class ProviderTextError extends Schema.TaggedError<ProviderTextError>()("ProviderTextError", {
  code: Schema.Literals([
    "provider-unconfigured",
    "provider-auth",
    "provider-rate-limit",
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
  } | null
}

/** Makes one OpenAI-compatible text completion request. */
export class ProviderText extends Context.Service<
  ProviderText,
  {
    /** Generates text for a server-selected model using the supplied input. */
    readonly generate: (input: string) => Effect.Effect<ProviderTextResult, ProviderTextError>
  }
>()("EFP/ProviderText") {}

/** Allows offline transport and deadline control in tests. */
interface ProviderTextOptions {
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
  readonly timeout?: Duration.Input
}

/** Resolves server-owned configuration without retaining a clear-text credential. */
export function readProviderTextConfig(
  env: Readonly<Record<string, string | undefined>>,
): ProviderTextConfig | undefined {
  const provider = env.AI_API_PROVIDER?.trim().toLowerCase()
  const model = env.AI_MODEL_ID?.trim()
  const key = env.AI_API_KEY?.trim()
  const baseUrl = env.AI_API_BASE_URL?.trim() || (provider === "polza" ? polzaBaseUrl : undefined)
  if (!provider || !model || !key || !baseUrl) return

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
  return { provider, model, endpoint: endpoint.href, key: Redacted.make(key) }
}

/** Binds an interruptible request to one configured provider and timeout. */
export function providerTextLayer(config?: ProviderTextConfig, options: ProviderTextOptions = {}) {
  const request = options.fetch ?? fetch
  const timeout = options.timeout ?? "30 seconds"

  const generate = Effect.fnUntraced(function* (input: string) {
    if (!config) return yield* new ProviderTextError({ code: "provider-unconfigured" })

    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const reply = await request(config.endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${Redacted.value(config.key)}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: config.model,
            messages: [{ role: "user", content: input }],
            max_tokens: maxCompletionTokens,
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
    if (!text?.trim()) return yield* new ProviderTextError({ code: "provider-invalid-response" })

    const usage = completion.usage
    return {
      text,
      usage: usage
        ? { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, totalTokens: usage.total_tokens }
        : null,
    }
  })

  return Layer.succeed(ProviderText, ProviderText.of({ generate }))
}
