import { Context, Effect, Layer, Predicate, Redacted, Schema } from "effect"
import { mediaRevertMessage } from "@opencode/util/efp-media-revert"
import { efpDesktopVideoResumeCommand, efpVideoResumeErrors, efpVideoResumeIssue } from "@opencode/schema/efp-desktop-runtime"
import path from "node:path"
import { videoCommandRoute, webCatalog, webRoute, webStartup } from "./policy"
import { inWorkspace, projectRoot, sessionBody } from "./scope"

interface WorkspaceOptions {
  readonly desktop?: boolean
  readonly root: string
  readonly endpoint: URL
  readonly authorization: string
  readonly signal: AbortSignal
}

/** One isolated local process owns all sessions, credentials and events for this project. */
class Workspace extends Context.Service<
  Workspace,
  {
    readonly desktop: boolean
    readonly root: string
    readonly origin: string
    readonly credential: Redacted.Redacted<string>
    readonly signal: AbortSignal
  }
>()("EFP/Web/Workspace") {}

const decodeJSON = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const maxJsonBytes = 32 * 1024 * 1024
const commonHeaders = { "cache-control": "no-store", "x-content-type-options": "nosniff" }

function failure(status: number, message = "EFP Web request unavailable") {
  return Response.json({ message }, { status, headers: commonHeaders })
}

/** End the event feed on revocation or shutdown. An unrelated upstream failure still breaks the stream. */
function eventFeed(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader()
  let cancelled = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (cancelled) return
        if (result.done || signal.aborted) controller.close()
        else controller.enqueue(result.value)
      } catch (error) {
        if (cancelled) return
        if (signal.aborted) controller.close()
        else controller.error(error)
      }
    },
    cancel(reason) {
      cancelled = true
      return reader.cancel(reason).catch(() => undefined)
    },
  })
}

/** Bound actual bytes, including requests without Content-Length. Never buffer files or the event feed. */
async function boundedJSON(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let size = 0
  let text = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > maxJsonBytes) throw new RangeError()
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

const jsonBody = (stream: ReadableStream<Uint8Array>, status: number) =>
  Effect.tryPromise({
    try: () => boundedJSON(stream),
    catch: (error) => failure(status === 400 && error instanceof RangeError ? 413 : status),
  }).pipe(Effect.flatMap((text) => decodeJSON(text).pipe(Effect.mapError(() => failure(status)))))

/** Forward only the wire fields needed by the OpenCode client. */
const proxy = Effect.fnUntraced(function* (request: Request) {
  const { root, origin, credential, signal: lifetime, desktop } = yield* Workspace
  if (lifetime.aborted) return failure(503)
  const url = new URL(request.url)
  const route = url.pathname
  if (request.headers.has("upgrade") || !webRoute(request.method, route, desktop)) return failure(403)
  const incoming = request.body
  if (incoming && !/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return failure(415)
  }
  const input = incoming ? yield* jsonBody(incoming, 400) : {}
  if (!Predicate.isObject(input)) return failure(400)
  const allowed = yield* Effect.tryPromise({
    try: () => inWorkspace(root, request, url, input),
    catch: () => failure(403),
  })
  if (lifetime.aborted) return failure(503)
  if (!allowed) return failure(403)
  // The shared client refreshes worktrees on mount. This workspace has no other checkout.
  if (route === "/api/worktree/refresh") return new Response(null, { status: 204, headers: commonHeaders })
  // No raw configuration document, source path or inherited environment belongs in the browser.
  const startup = webStartup(route, root, desktop)
  if (startup) return Response.json(startup, { headers: commonHeaders })

  const target = new URL(origin)
  target.pathname = route
  target.search = url.search
  if (request.method === "GET" && target.searchParams.get("location[directory]") === "")
    target.searchParams.set("location[directory]", root)
  const event = route === "/api/event"
  const file = route.startsWith("/api/fs/read/") || route.startsWith("/api/experimental/media/")
  const headers = new Headers({
    authorization: Redacted.value(credential),
    "x-opencode-directory": encodeURIComponent(root),
    "accept-encoding": "identity",
    accept: event ? "text/event-stream" : file ? "*/*" : "application/json",
  })
  if (file) {
    for (const key of ["range", "if-range", "if-none-match", "if-modified-since"]) {
      const value = request.headers.get(key)
      if (value) headers.set(key, value)
    }
  }
  const create = request.method === "POST" && route === "/api/session"
  const timeout = videoCommandRoute(request.method, route) ? 920_000 : 60_000
  const signal = AbortSignal.any([lifetime, request.signal, ...(event ? [] : [AbortSignal.timeout(timeout)])])
  // The child can exit between the location check and the write. Never reuse its credentials after that.
  const send = (target: URL, method: string, body?: string) =>
    Effect.tryPromise({
      try: () => {
        signal.throwIfAborted()
        return fetch(target, { method, headers, body, credentials: "omit", proxy: false, redirect: "error", signal })
      },
      catch: () => failure(lifetime.aborted ? 503 : request.signal.aborted ? 499 : 502),
    })

  if (
    (request.method === "POST" || (request.method === "DELETE" && route.endsWith("/revert"))) &&
    route.startsWith("/api/session") &&
    (!route.endsWith("/interrupt") || url.searchParams.get("resume") === "true")
  ) {
    const location = yield* send(new URL("/api/location", origin), "GET")
    if (!location.ok || !location.body) {
      void location.body?.cancel().catch(() => undefined)
      return failure(502)
    }
    const current = yield* jsonBody(location.body, 502)
    if (!projectRoot(root, current)) {
      return failure(
        403,
        "Откройте корень проекта для работы с агентом. Вложенные папки и связанные рабочие деревья недоступны.",
      )
    }
  }
  const body = create ? JSON.stringify(sessionBody(root, input)) : incoming ? JSON.stringify(input) : undefined
  if (body !== undefined) headers.set("content-type", "application/json")
  const upstream = yield* send(target, request.method, body)
  if (!upstream.ok && upstream.status !== 304) {
    // Rebuild only known, path-free messages. Never pass arbitrary diagnostics to the browser.
    if (upstream.status === 500 && upstream.body && videoCommandRoute(request.method, route)) {
      const error = yield* jsonBody(upstream.body, 502)
      if (Predicate.isObject(error) && error._tag === "CommandExecutionError" &&
        error.command === efpDesktopVideoResumeCommand && typeof error.message === "string") {
        const issue = efpVideoResumeIssue(error.message)
        if (issue) return Response.json({
          _tag: "CommandExecutionError", command: efpDesktopVideoResumeCommand, message: efpVideoResumeErrors[issue],
        }, { status: 500, headers: commonHeaders })
      }
      return failure(500)
    }
    if (upstream.status === 500 && upstream.body && /^\/api\/session\/ses_[\w-]+\/revert(?:\/stage)?$/.test(route)) {
      const error = yield* jsonBody(upstream.body, 502)
      if (Predicate.isObject(error) && error._tag === "UnknownError" && typeof error.ref === "string") {
        const message = mediaRevertMessage(error.ref)
        if (message) return Response.json({ _tag: "UnknownError", ref: error.ref, message }, { status: 500, headers: commonHeaders })
      }
      return failure(500)
    }
    void upstream.body?.cancel().catch(() => undefined)
    return failure(upstream.status)
  }
  if (route.endsWith("/connect/key")) {
    void upstream.body?.cancel().catch(() => undefined)
    return new Response(null, { status: 204, headers: commonHeaders })
  }
  if (/^\/api\/(?:info|project|model|agent|provider|integration)(?:\/|$)/.test(route)) {
    if (!upstream.body) return failure(502)
    const result = yield* jsonBody(upstream.body, 502)
    const data = webCatalog(route, root, result)
    return data ? Response.json(data, { headers: commonHeaders }) : failure(502)
  }

  const outgoing = new Headers(commonHeaders)
  for (const key of ["content-type", "content-range", "accept-ranges", "etag", "last-modified", "retry-after"]) {
    const value = upstream.headers.get(key)
    if (value) outgoing.set(key, value)
  }
  if (file) {
    outgoing.set("content-disposition", upstream.headers.get("content-disposition") ?? "attachment")
    outgoing.set("content-security-policy", "default-src 'none'; sandbox")
  }
  const stream = event && upstream.body ? eventFeed(upstream.body, signal) : upstream.body
  return new Response(stream, { status: upstream.status, headers: outgoing })
})

/** Build the workspace handler behind EFP's same-origin and browser-session checks. */
export function createWorkspaceProxy(options: WorkspaceOptions): (request: Request) => Promise<Response> {
  const { endpoint, root } = options
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search ||
    endpoint.hash ||
    !path.isAbsolute(root) ||
    !/^Basic [a-zA-Z0-9+/]+=*$/.test(options.authorization)
  )
    throw new Error("Invalid EFP Web workspace settings")

  const workspace = Layer.succeed(Workspace, {
    desktop: options.desktop === true,
    root,
    origin: endpoint.origin,
    credential: Redacted.make(options.authorization),
    signal: options.signal,
  })
  return (request) =>
    proxy(request).pipe(
      Effect.provide(workspace),
      Effect.catch((response) => Effect.succeed(response)),
      Effect.runPromise,
    )
}
