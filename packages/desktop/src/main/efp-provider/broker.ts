import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

import { Effect, Exit, Redacted, Schema } from "effect"
import { DesktopProvider } from "./service"
import { decodeMediaRequest, decodeVideoReceipt, type MediaFailure, type MediaHost } from "./media"

const maxRequestBytes = 1024 * 1024
const maxResponseBytes = 8 * 1024 * 1024
const maxRequests = 4
const requestTimeMs = 180_000
const path = "/v1/chat/completions"
const mediaPath = "/v1/efp/media"
const mediaRequestLimit = 13_350_000
/** Accepts compatible chat fields while dropping aggregator-specific routing overrides. */
const TargetModel = Schema.Struct({
  model: Schema.String,
  messages: Schema.optionalKey(Schema.Array(Schema.Json)),
  tools: Schema.optionalKey(Schema.Array(Schema.Json)),
  tool_choice: Schema.optionalKey(Schema.Json),
  parallel_tool_calls: Schema.optionalKey(Schema.Boolean),
  stream: Schema.optionalKey(Schema.Boolean),
  stream_options: Schema.optionalKey(Schema.Json),
  max_tokens: Schema.optionalKey(Schema.Number),
  max_completion_tokens: Schema.optionalKey(Schema.Number),
  temperature: Schema.optionalKey(Schema.Number),
  top_p: Schema.optionalKey(Schema.Number),
  frequency_penalty: Schema.optionalKey(Schema.Number),
  presence_penalty: Schema.optionalKey(Schema.Number),
  stop: Schema.optionalKey(Schema.Json),
  seed: Schema.optionalKey(Schema.Number),
  response_format: Schema.optionalKey(Schema.Json),
  reasoning_effort: Schema.optionalKey(Schema.String),
})
const decodeTarget = Schema.decodeUnknownOption(TargetModel)

/** Only the main process can bind a native confirmation host to this particular broker. */
export const openModelBroker = Effect.fnUntraced(function* (confirm?: MediaHost["confirm"]) {
  const provider = yield* DesktopProvider.Service
  return yield* openProviderBroker(provider, confirm)
})

/** Reuse the same authenticated transport in supervised Web without opening a native credential store. */
export const openProviderBroker = Effect.fnUntraced(function* (
  provider: Pick<DesktopProvider.Service["Service"], "complete" | "media" | "receiveVideo">,
  confirm?: MediaHost["confirm"],
) {
  const token = Redacted.make(randomBytes(32).toString("base64url"))
  const expected = Buffer.from("Bearer " + Redacted.value(token))
  let activeRequests = 0
  let activeMedia = false

  const server = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
          const listener = createServer({ headersTimeout: 5_000, requestTimeout: 15_000 }, (request, response) => {
            void handle(request, response).catch(() => {
              if (response.headersSent) response.destroy()
              else reply(response, 502, "provider-unavailable")
            })
          })
          listener.maxConnections = 12
          listener.once("error", reject)
          listener.listen(0, "127.0.0.1", () => {
            listener.removeListener("error", reject)
            resolve(listener)
          })
        }),
      catch: () => new Error("EFP model broker could not listen"),
    }),
    (listener) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            listener.close(() => resolve())
            listener.closeAllConnections()
          }),
      ),
  )
  const address = server.address()
  if (!address || typeof address === "string")
    return yield* Effect.fail(new Error("EFP model broker address unavailable"))
  const port = address.port
  return { url: "http://127.0.0.1:" + port, token }

  /** Authorizes one request and releases its concurrency slot after the response closes. */
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const wantedHost = "127.0.0.1:" + port
    if (request.headers.host !== wantedHost || request.headers.origin !== undefined)
      return reply(response, 403, "forbidden")
    const supplied = Buffer.from(request.headers.authorization ?? "")
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return reply(response, 401, "unauthorized")
    const media = request.url === mediaPath
    if (request.method !== "POST" || (!media && request.url !== path)) return reply(response, 404, "not-found")
    const revision = request.headers["x-efp-profile-revision"]
    if (typeof revision !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(revision))
      return reply(response, 400, "invalid-request")
    if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
      return reply(response, 415, "invalid-request")
    const limit = media ? mediaRequestLimit : maxRequestBytes
    if (Number(request.headers["content-length"]) > limit) return reply(response, 413, "request-too-large")
    if (media && (activeMedia || activeRequests >= maxRequests)) return mediaError(response, "busy")
    if (activeRequests >= maxRequests) return reply(response, 429, "broker-busy")

    activeRequests++
    if (media) activeMedia = true
    const controller = new AbortController()
    // A previous uncertain reservation can reject this request before it reaches the provider.
    if (!media) response.setHeader("X-EFP-Charge", "not-sent")
    const close = () => controller.abort()
    const timeout = setTimeout(() => {
      if (response.headersSent) response.destroy()
      else if (media) mediaError(response, "unconfirmed")
      else reply(response, 504, "provider-timeout")
      controller.abort()
    }, media ? 900_000 : requestTimeMs)
    response.once("close", close)
    try {
      const content = await requestBody(request, controller.signal, limit)
      if (content === undefined) return reply(response, 413, "request-too-large")
      if (media) {
        const receipt = decodeVideoReceipt(content)
        if (receipt) {
          if (!provider.receiveVideo) return mediaError(response, "not-configured")
          const saved = await Effect.runPromiseExit(provider.receiveVideo(revision, receipt), { signal: controller.signal })
          if (!Exit.isSuccess(saved) || !saved.value) return mediaError(response, "unconfirmed")
          response.writeHead(204, { "Cache-Control": "no-store" })
          response.end()
          return
        }
        const input = decodeMediaRequest(content)
        if (!input) return mediaError(response, "invalid-input")
        if (!provider.media) return mediaError(response, "not-configured")
        const result = await Effect.runPromiseExit(provider.media(revision, input, controller.signal, confirm), {
          signal: controller.signal,
        })
        if (response.writableEnded || response.destroyed) return
        if (Exit.isFailure(result))
          return mediaError(response, result.cause.reasons.find(reason => reason._tag === "Fail")?.error ?? "unconfirmed")
        const { type, model, usd, bytes } = result.value
        response.writeHead(200, {
          "Content-Type": type,
          "Content-Length": bytes.length,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-EFP-Media-Model": model,
          "X-EFP-Media-Usd": String(usd),
          "X-EFP-Media-Sha256": createHash("sha256").update(bytes).digest("hex"),
        })
        response.end(bytes)
        return
      }
      const selected = decodeTarget(JSON.parse(content))
      if (selected._tag === "None") return reply(response, 400, "invalid-request")

      const session = request.headers["x-efp-session"]
      const parent = request.headers["x-efp-parent"]
      const root = request.headers["x-efp-root"]
      const bound = request.headers["x-efp-model"]
      // A project hook may replace the JSON after routing. Never send that body to another approved endpoint.
      if ((bound !== undefined || session !== undefined || parent !== undefined || root !== undefined) && bound !== selected.value.model)
        return reply(response, 400, "model-unavailable")
      const context = typeof session === "string" && (parent === undefined || typeof parent === "string")
        && (root === undefined || typeof root === "string") ? { session, parent, root } : undefined
      const result = await Effect.runPromiseExit(
        provider.complete(revision, selected.value.model, JSON.stringify(selected.value), controller.signal, context, () => {
          response.setHeader("X-EFP-Charge", "unknown")
        }),
        {
          signal: controller.signal,
        },
      )
      if (response.writableEnded || response.destroyed) return
      if (Exit.isFailure(result)) {
        const code = result.cause.reasons.find((reason) => reason._tag === "Fail")?.error
        if (code?.startsWith("budget-")) return reply(response, 422, code)
        if (code === "stale-profile" || code === "not-configured") return reply(response, 409, code)
        if (code === "invalid-input") return reply(response, 400, "model-unavailable")
        return reply(response, 502, "provider-unavailable")
      }
      const upstream = result.value
      const type = upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
      if (!upstream.ok || !upstream.body || (type !== "text/event-stream" && type !== "application/json")) {
        void upstream.body?.cancel().catch(() => undefined)
        const code = upstream.status
        const status = code === 401 || code === 403 || code === 429 ? code : 502
        if (status !== 502) response.removeHeader("X-EFP-Charge")
        return reply(response, status, status === 429 ? "provider-rate-limited" : "provider-rejected")
      }

      response.removeHeader("X-EFP-Charge")
      response.writeHead(200, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      })
      let forwarded = 0
      const bounded = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          forwarded += chunk.byteLength
          if (forwarded > maxResponseBytes) return callback(new Error("EFP provider response limit"))
          callback(null, chunk)
        },
      })
      await pipeline(upstream.body, bounded, response, { signal: controller.signal })
    } catch (error) {
      if (!response.writableEnded && !response.destroyed) {
        if (response.headersSent) response.destroy()
        else if (media) mediaError(response, error instanceof SyntaxError ? "invalid-input" : "unconfirmed")
        else reply(response, error instanceof SyntaxError ? 400 : 502, "invalid-request")
      }
    } finally {
      clearTimeout(timeout)
      response.removeListener("close", close)
      controller.abort()
      activeRequests--
      if (media) activeMedia = false
    }
  }
})

/** The regular Desktop sidecar retains the original main-window consent policy. */
export const startDesktopModelBroker = openModelBroker()

/** Reads only a bounded JSON request, leaving the connection available for a 413 response. */
async function requestBody(request: IncomingMessage, signal: AbortSignal, limit: number) {
  const pieces: Buffer[] = []
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (signal.aborted) return
    const bytes = Buffer.from(chunk)
    length += bytes.length
    if (length > limit) {
      request.pause()
      return
    }
    pieces.push(bytes)
  }
  return Buffer.concat(pieces, length).toString("utf8")
}

/** Only this fixed failure vocabulary crosses the authenticated media channel. */
function mediaError(response: ServerResponse, code: MediaFailure) {
  const statuses = {
    "invalid-input": 400, "cancelled": 403, "not-configured": 409, "stale-profile": 409,
    "already-requested": 409, "rejected": 422, "busy": 429, "rate-limited": 429,
    "unavailable": 503, "unconfirmed": 502, "budget-blocked": 422,
    "video-pending": 409, "video-missing": 404,
  }
  if (response.writableEnded || response.destroyed) return
  response.setHeader("X-EFP-Media-Error", code)
  reply(response, statuses[code], code)
}

// A local policy refusal must not open the upstream billing dialog or trigger a provider retry.
const budgetMessages = new Map([
  ["budget-pricing", "EFP requires a saved text rate for this model. Check AI API settings and remove non-text attachments."],
  ["budget-history", "EFP could not match this chat to the saved budget. Check the original chat and currency."],
  ["budget-context", "The request and output limit exceed the configured context window. Shorten the request or check the model limits."],
  ["budget-exhausted", "The remaining chat budget cannot cover the next request. Review the spending limit for this conversation."],
  ["budget-unknown", "A previous request has no confirmed usage. EFP has kept its reservation. Check the provider before continuing."],
  ["budget-unavailable", "EFP could not confirm the saved budget. Check local storage before continuing."],
])

/** Reports only normalized error codes and never includes upstream error text. */
function reply(response: ServerResponse, status: number, code: string) {
  if (response.writableEnded || response.destroyed) return
  response.writeHead(status, { "Content-Type": "application/json", Connection: "close", "Cache-Control": "no-store" })
  response.end(JSON.stringify({ error: { code, message: budgetMessages.get(code) ?? code } }))
}
