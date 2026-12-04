import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

import { Effect, Exit, Redacted, Schema } from "effect"
import { DesktopProvider } from "./service"

const maxRequestBytes = 1024 * 1024
const maxResponseBytes = 8 * 1024 * 1024
const maxRequests = 4
const requestTimeMs = 180_000
const path = "/v1/chat/completions"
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

/** Opens a scoped loopback broker for one Desktop-owned sidecar. */
export const startDesktopModelBroker = Effect.gen(function* () {
  const provider = yield* DesktopProvider.Service
  const token = Redacted.make(randomBytes(32).toString("base64url"))
  const expected = Buffer.from("Bearer " + Redacted.value(token))
  let activeRequests = 0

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
    if (request.method !== "POST" || request.url !== path) return reply(response, 404, "not-found")
    const revision = request.headers["x-efp-profile-revision"]
    if (typeof revision !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(revision))
      return reply(response, 400, "invalid-request")
    if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
      return reply(response, 415, "invalid-request")
    if (Number(request.headers["content-length"]) > maxRequestBytes) return reply(response, 413, "request-too-large")
    if (activeRequests >= maxRequests) return reply(response, 429, "broker-busy")

    activeRequests++
    const controller = new AbortController()
    const close = () => controller.abort()
    const timeout = setTimeout(() => {
      if (response.headersSent) response.destroy()
      else reply(response, 504, "provider-timeout")
      controller.abort()
    }, requestTimeMs)
    response.once("close", close)
    try {
      const content = await requestBody(request, controller.signal)
      if (content === undefined) return reply(response, 413, "request-too-large")
      const body: unknown = JSON.parse(content)
      const selected = decodeTarget(body)
      if (selected._tag === "None") return reply(response, 400, "invalid-request")

      const result = await Effect.runPromiseExit(
        provider.complete(revision, selected.value.model, JSON.stringify(selected.value), controller.signal),
        {
          signal: controller.signal,
        },
      )
      if (response.writableEnded || response.destroyed) return
      if (Exit.isFailure(result)) {
        const code = result.cause.reasons.find((reason) => reason._tag === "Fail")?.error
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
        return reply(response, status, status === 429 ? "provider-rate-limited" : "provider-rejected")
      }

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
        else reply(response, error instanceof SyntaxError ? 400 : 502, "invalid-request")
      }
    } finally {
      clearTimeout(timeout)
      response.removeListener("close", close)
      controller.abort()
      activeRequests--
    }
  }
})

/** Reads only a bounded JSON request, leaving the connection available for a 413 response. */
async function requestBody(request: IncomingMessage, signal: AbortSignal) {
  const pieces: Buffer[] = []
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (signal.aborted) return
    const bytes = Buffer.from(chunk)
    length += bytes.length
    if (length > maxRequestBytes) {
      request.pause()
      return
    }
    pieces.push(bytes)
  }
  return Buffer.concat(pieces, length).toString("utf8")
}

/** Reports only normalized error codes and never includes upstream error text. */
function reply(response: ServerResponse, status: number, code: string) {
  if (response.writableEnded || response.destroyed) return
  response.writeHead(status, { "Content-Type": "application/json", Connection: "close", "Cache-Control": "no-store" })
  response.end(JSON.stringify({ error: { code, message: code } }))
}
