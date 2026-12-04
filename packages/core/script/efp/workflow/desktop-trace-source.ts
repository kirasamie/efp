import { NodeServices } from "@effect/platform-node"
import { EfpSessionTracePage } from "@opencode/schema/efp-session-trace"
import { Context, Effect, FileSystem, Layer, Redacted, Schema } from "effect"
import { createHash } from "node:crypto"
import { isAbsolute, normalize } from "node:path"
import { GitWorkspace, gitWorkspaceLayer } from "./git-workspace"

const tracePageLimit = 50
const maxResponseBytes = 128 * 1024
const sessionIdPattern = /^ses_[a-zA-Z0-9]{1,120}$/
const SessionLocation = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Struct({ id: Schema.String, location: Schema.Struct({ directory: Schema.String }) }) }),
)
const decodeLocation = Schema.decodeUnknownEffect(SessionLocation)
const decodePage = Schema.decodeUnknownEffect(Schema.fromJsonString(EfpSessionTracePage), { onExcessProperty: "error" })

/** Describes the configured local OpenCode listener without accepting client-selected endpoints. */
export interface DesktopTraceConfig {
  readonly port: number
  readonly password: Redacted.Redacted<string>
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
}

/** Returns only public failure codes without exposing credentials, paths, or response bodies. */
export class DesktopTraceError extends Schema.TaggedError<DesktopTraceError>()("DesktopTraceError", {
  code: Schema.Literals(["trace-unconfigured", "trace-source-unavailable", "trace-scope-mismatch"]),
}) {}

/** Reads sanitized activity only for the run's approved repository and Git revision. */
export class DesktopTraceSource extends Context.Service<
  DesktopTraceSource,
  {
    /** Loads one bounded, validated page from the explicitly linked Desktop session. */
    readonly read: (input: {
      readonly sessionId: string
      readonly after: number | null
      readonly repoId: string
      readonly revision: string
    }) => Effect.Effect<EfpSessionTracePage, DesktopTraceError>
  }
>()("EFP/DesktopTraceSource") {}

const unavailable = () => new DesktopTraceError({ code: "trace-source-unavailable" })
const mismatch = () => new DesktopTraceError({ code: "trace-scope-mismatch" })
const unconfigured = () => new DesktopTraceError({ code: "trace-unconfigured" })

/** Reads a process-local port and Basic auth password without putting the secret in a URL. */
export function readDesktopTraceConfig(
  env: Readonly<Record<string, string | undefined>>,
): DesktopTraceConfig | undefined {
  const port = env.EFP_WORKFLOW_OPENCODE_PORT?.trim()
  const password = env.EFP_WORKFLOW_OPENCODE_PASSWORD
  if (!port || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 || !password || password.length > 2048)
    return undefined
  return { port: Number(port), password: Redacted.make(password) }
}

/** Limits bytes read even when the response is chunked or compressed. */
async function readBoundedBody(response: Response) {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error("OpenCode trace response unavailable")
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let bytes = 0
  let body = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return body + decoder.decode()
      bytes += value.byteLength
      if (bytes > maxResponseBytes) throw new Error("OpenCode trace response exceeded its byte limit")
      body += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

/** Constructs the loopback adapter with server-owned Git and filesystem dependencies. */
export function desktopTraceSourceLayer(config?: DesktopTraceConfig, repoRoot?: string) {
  return Layer.effect(
    DesktopTraceSource,
    Effect.gen(function* () {
      const git = yield* GitWorkspace
      const fs = yield* FileSystem.FileSystem

      const read: DesktopTraceSource["Service"]["read"] = Effect.fnUntraced(
        function* (input) {
          if (!config || !repoRoot || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
            return yield* Effect.fail(unconfigured())
          if (
            !sessionIdPattern.test(input.sessionId) ||
            (input.after !== null && (!Number.isSafeInteger(input.after) || input.after < 0))
          )
            return yield* Effect.fail(mismatch())

          const origin = "http://127.0.0.1:" + config.port
          const session = encodeURIComponent(input.sessionId)
          const authentication =
            "Basic " + Buffer.from("opencode:" + Redacted.value(config.password)).toString("base64")
          const transport = config.fetch ?? globalThis.fetch
          const get = (path: string) =>
            Effect.tryPromise({
              try: async (signal) =>
                readBoundedBody(
                  await transport(origin + path, {
                    method: "GET",
                    redirect: "error",
                    signal,
                    headers: { authorization: authentication, accept: "application/json" },
                  }),
                ),
              catch: unavailable,
            })

          /** Checks the actual canonical worktree and pinned HEAD before accepting any page. */
          const checkScope = Effect.gen(function* () {
            const location = yield* get("/api/session/" + session).pipe(
              Effect.flatMap(decodeLocation),
              Effect.mapError(unavailable),
            )
            if (location.data.id !== input.sessionId || !isAbsolute(location.data.location.directory))
              return yield* Effect.fail(mismatch())

            const root = yield* fs.realPath(repoRoot).pipe(Effect.mapError(mismatch))
            // Limit resolution to the configured path or its canonical form, avoiding user-directed network paths.
            const directory = normalize(location.data.location.directory)
            if (directory !== normalize(repoRoot) && directory !== normalize(root))
              return yield* Effect.fail(mismatch())
            const canonical = yield* fs.realPath(location.data.location.directory).pipe(Effect.mapError(mismatch))
            if (canonical !== root || createHash("sha256").update(canonical).digest("hex") !== input.repoId)
              return yield* Effect.fail(mismatch())

            const pin = yield* git.read().pipe(Effect.mapError(mismatch))
            if (pin.repoId !== input.repoId || pin.baseRevision !== input.revision)
              return yield* Effect.fail(mismatch())
          })

          yield* checkScope
          const params = new URLSearchParams({ limit: String(tracePageLimit) })
          if (input.after !== null) params.set("after", String(input.after))
          const page = yield* get("/api/experimental/session/" + session + "/efp-trace?" + params.toString()).pipe(
            Effect.flatMap(decodePage),
            Effect.mapError(unavailable),
          )
          let previous = input.after ?? -1
          for (const event of page.events) {
            if (event.sequence <= previous) return yield* Effect.fail(unavailable())
            previous = event.sequence
          }
          if (
            page.events.length > tracePageLimit ||
            (page.through ?? -1) < previous ||
            (page.more && (page.through ?? -1) <= (input.after ?? -1))
          )
            return yield* Effect.fail(unavailable())
          yield* checkScope
          return page
        },
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () => Effect.fail(unavailable()),
        }),
      )

      return DesktopTraceSource.of({ read })
    }),
  ).pipe(Layer.provide(gitWorkspaceLayer(repoRoot)), Layer.provide(NodeServices.layer))
}
