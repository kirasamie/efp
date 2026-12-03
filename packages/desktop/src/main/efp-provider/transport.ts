import type { ProviderFailure } from "@opencode/schema/efp-desktop-provider"
import { Effect, Redacted, Schema } from "effect"

type Fetch = (url: string, init: RequestInit) => Promise<Response>

const maxBodyBytes = 2 * 1024 * 1024

/** Validates the catalog envelope while tolerating provider-specific extra fields. */
const CatalogReply = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
)

/** Validates only the completion response fields needed to identify a working key. */
const ProbeReply = Schema.fromJsonString(
  Schema.Struct({
    choices: Schema.NonEmptyArray(Schema.Struct({ message: Schema.Struct({ role: Schema.Literal("assistant") }) })),
  }),
)

/** Bounds the decompressed bytes consumed from the response stream. */
async function readBody(body: ReadableStream<Uint8Array> | null) {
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
      if (size > maxBodyBytes) {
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
) {
  const response = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { ...init, redirect: "error", signal })
      if (response.ok) return { status: response.status, text: await readBody(response.body) }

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
  if (response.text === undefined) return yield* Effect.fail(unavailable)
  return response.text
})

/** Lists unique model IDs using the saved endpoint and its provider-specific authorization policy. */
export const catalogModels = Effect.fnUntraced(function* (
  fetch: Fetch,
  endpoint: string,
  key: Redacted.Redacted<string> | undefined,
) {
  const secret = key === undefined ? undefined : Redacted.value(key)
  const text = yield* request(fetch, endpoint, "catalog-unavailable", {
    method: "GET",
    headers: secret === undefined ? {} : { Authorization: "Bearer " + secret },
  })
  const reply = yield* Schema.decodeUnknownEffect(CatalogReply)(text).pipe(
    Effect.mapError((): ProviderFailure => "catalog-unavailable"),
  )
  const ids = reply.data
    .map((item) => item.id)
    .filter((id) => /^[!-~]{1,256}$/.test(id) && (secret === undefined || !id.includes(secret)))
  return Array.from(new Set(ids), (id) => ({ id }))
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
