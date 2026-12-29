import { createHash, randomBytes, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { link, lstat, mkdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import type { EfpWebHistory } from "@opencode/schema/efp-web"
import { webOrigin } from "../../../../app/src/runtime/platform/efp-web-origin"
import { createWebAccess } from "./access"
import { clientIdentity, composeWebChannel } from "./compose-channel"
import { createOAuth } from "./oauth"
import { oauthClients } from "./oauth-identity"
import { savedClients } from "./oauth-store"
import { containerAccess } from "../container-access"
import { readWebAccess } from "./container-access"
import { desktopFrame } from "./desktop"
import { webProfile } from "./migration/profile"
import { createWorkspaceProxy } from "./proxy"
import { videoCommandRoute } from "./policy"
import { openWebChannel, webChannel } from "./release"
import { startWebSidecar } from "./sidecar"

const cliExited = "EFP Web CLI exited unexpectedly. The workspace has been closed."

function options() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      port: { type: "string", default: "4319" },
      origin: { type: "string" },
      "model-url": { type: "string" },
      model: { type: "string" },
      tools: { type: "boolean" },
      "desktop-stdio": { type: "boolean" },
      container: { type: "boolean" },
    },
  })
  if (positionals.length !== 1 || !isAbsolute(positionals[0]))
    throw new Error("Specify a single absolute project directory.")
  if (!/^(?:0|[1-9]\d{0,4})$/.test(values.port) || Number(values.port) > 65535) throw new Error("Invalid Web port.")
  const container = values.container === true
  const address = container ? process.env.EFP_WEB_HTTPS_ORIGIN : values.origin
  const remote = address !== undefined ? webOrigin(address) : undefined
  if (address !== undefined && !remote?.startsWith("https://"))
    throw new Error("Use a canonical HTTPS origin behind a trusted reverse proxy.")
  const baseURL = values["model-url"]
  const desktop = values["desktop-stdio"] === true
  if (container && process.env.EFP_OPERATOR_INPUT === "1" &&
      (baseURL !== undefined || values.model !== undefined || values.tools))
    throw new Error("Operator input cannot be combined with a local relay.")
  if (
    container &&
    (process.platform !== "linux" || !existsSync("/.dockerenv") || desktop || values.origin !== undefined ||
      values.port !== "4319" || (address !== undefined &&
        (address !== remote || address.length > 300 || process.env.EFP_OPERATOR_INPUT !== "1")))
  )
    throw new Error("Invalid Web container settings.")
  if (desktop && (remote || baseURL || values.model || values.tools || process.stdin.isTTY))
    throw new Error("Invalid Web Desktop launch.")
  if (baseURL !== undefined || values.model !== undefined || values.tools) {
    if (!baseURL || !values.model) throw new Error("Specify both --model-url and --model for local inference.")
  }
  return {
    directory: positionals[0],
    container,
    desktop,
    port: Number(values.port),
    remote,
    model: baseURL && values.model ? { id: values.model, baseURL, tools: values.tools === true } : undefined,
  }
}

function inside(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path)
}

/** Bind the history label to this private profile, even when two servers use the same project path. */
async function profileMarker(home: string) {
  const file = join(home, "browser-scope")
  if (!existsSync(file)) {
    // Publish a complete marker without overwriting a concurrent first launch.
    const staged = join(home, ".browser-" + randomBytes(16).toString("hex"))
    await writeFile(staged, randomBytes(16).toString("hex"), { flag: "wx", mode: 0o600 })
    try {
      await link(staged, file)
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    } finally {
      await unlink(staged)
    }
  }
  const info = await lstat(file)
  if (!info.isFile() || info.size !== 32) throw new Error("Web profile scope is invalid.")
  const scope = await readFile(file, "utf8")
  if (!/^[0-9a-f]{32}$/.test(scope)) throw new Error("Web profile scope is invalid.")
  return scope
}

async function workspace(directory: string, container: boolean) {
  const root = await realpath(directory)
  const channel = await realpath(webChannel)
  if (inside(root, channel) || inside(channel, root))
    throw new Error("Select the project outside the Web deployment directory. Use a separate checkout to edit EFP.")
  if (!(await stat(root)).isDirectory() || root === resolve(root, ".."))
    throw new Error("Select the project directory, not the disk root.")
  const { home: target } = webProfile(root)
  if (inside(root, target) || inside(target, root)) throw new Error("The project overlaps its private Web profile.")
  await mkdir(target, { recursive: true, mode: 0o700 })
  const home = await realpath(target)
  if (inside(root, home) || inside(home, root)) throw new Error("Web profile and project must stay separate.")
  const marker = await profileMarker(home)
  const history: EfpWebHistory = {
    id: createHash("sha256").update("efp-web-history-v1\0" + marker).digest("hex").slice(0, 32),
    storage: container ? "web-data" : "profile",
  }
  // The canonical path still selects SQLite. Only browser storage follows the private profile marker.
  return { root, home, scope: marker, history }
}

function responseHeaders(response: Response) {
  response.headers.set("x-content-type-options", "nosniff")
  response.headers.set("referrer-policy", "no-referrer")
  response.headers.set("cross-origin-resource-policy", "same-origin")
  response.headers.set("x-frame-options", "DENY")
  response.headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()")
  if (!response.headers.has("cache-control")) response.headers.set("cache-control", "no-store")
  return response
}

/** Give active feeds a bounded opportunity to deliver EOF before closing stalled connections. */
async function closeGateway(server: Bun.Server<undefined>) {
  const timer = setTimeout(() => void server.stop(true), 500)
  try {
    await server.stop(false)
  } finally {
    clearTimeout(timer)
  }
}

async function start() {
  const input = options()
  const operator = input.container
    ? await containerAccess("web", (body) => readWebAccess(body, input.remote), input.remote)
    : undefined
  if (input.container && input.remote && !operator?.providers.length)
    throw new Error("HTTPS in Compose requires an owner registration.")
  const saved = operator ? {} : await savedClients(new URL(input.remote ?? "http://127.0.0.1:" + input.port))
  const shutdown = new AbortController()
  const stop = () => shutdown.abort()
  const desktop = input.desktop ? await desktopFrame(stop) : undefined
  const bundled = await openWebChannel().catch(() => {
    throw new Error("Build the EFP Web client first with npm run build:efp:web in the checkout.")
  })
  const { root, home, scope, history } = await workspace(input.directory, input.container)
  shutdown.signal.throwIfAborted()
  const managed = operator?.chat && await (await import("./operator-broker")).startOperatorBroker(home, operator.chat)
  const broker = desktop ?? managed?.bootstrap
  const cli = await startWebSidecar({ root, home, model: input.model, broker }).catch(async error => {
    await managed?.close()
    throw error
  })
  const feed = input.container && process.env.EFP_WEB_UPDATES === "1"
    ? await composeWebChannel(bundled, "/run/efp-web-updates").catch(async error => {
        await cli.close().finally(() => managed?.close())
        throw error
      })
    : undefined
  const channel = feed ?? bundled
  const signal = AbortSignal.any([cli.signal, shutdown.signal])
  let gateway: Bun.Server<undefined> | undefined
  let control: Bun.Server<undefined> | undefined
  let terminal: ReturnType<typeof createInterface> | undefined
  try {
    signal.throwIfAborted()
    managed?.attach()
    const proxy = createWorkspaceProxy({ root, endpoint: cli.endpoint, authorization: cli.authorization, signal, desktop: !!desktop })
    gateway = Bun.serve({
      hostname: input.container ? "0.0.0.0" : "127.0.0.1",
      port: input.port,
      development: false,
      maxRequestBodySize: 32 * 1024 * 1024,
      idleTimeout: 75,
      async fetch(request, server) {
        if (signal.aborted) return responseHeaders(new Response(null, { status: 503 }))
        const url = new URL(request.url)
        const path = url.pathname
        if (path.startsWith("/efp/oauth/")) return responseHeaders(await oauth.handle(request))
        if (!access.permits(request)) return responseHeaders(new Response(null, { status: 403 }))
        if (path === "/efp/login" && request.method === "GET" && !url.search)
          return responseHeaders(Response.json({ providers: oauth.providers, pairing }))
        if (path === "/efp/desktop" && input.desktop && !url.search) return responseHeaders(access.desktop(request))
        if (path === "/efp/claim" && !url.search) return responseHeaders(access.claim(request))
        if (path === "/efp/pair" && pairing && !url.search) return responseHeaders(access.pair(request))
        if (path.startsWith("/api/") || path.startsWith("/efp/")) {
          const user = access.authorize(request)
          if (!user) return responseHeaders(new Response(null, { status: 401, headers: { "x-efp-auth": "required" } }))
          if (path === "/efp/logout" && request.method === "POST" && !url.search && !request.body)
            return responseHeaders(access.logout(request))
          if (path.startsWith("/api/")) {
            if (broker && path.startsWith("/api/integration") && request.method !== "GET")
              return responseHeaders(new Response(null, { status: 403 }))
            const stream = path === "/api/event" && request.method === "GET"
            const recovery = !!desktop && videoCommandRoute(request.method, path)
            if (stream || recovery) server.timeout(request, 0)
            const remaining = Math.max(1, user.expires - Date.now())
            const signal = AbortSignal.any([
              request.signal,
              user.lease.signal,
              AbortSignal.timeout(stream ? remaining : Math.min(recovery ? 920_000 : 60_000, remaining)),
            ])
            return responseHeaders(await proxy(new Request(request, { signal })))
          }
          if (request.method !== "GET" || url.search) return responseHeaders(new Response(null, { status: 404 }))
          if (path === "/efp/spending" && managed) {
            try {
              return responseHeaders(Response.json(managed.spending()))
            } catch {
              return responseHeaders(new Response(null, { status: 503 }))
            }
          }
          const { revision, protocol } = await channel.current()
          if (path === "/efp/version") return responseHeaders(Response.json({ revision, protocol }))
          if (path === "/efp/session")
            return responseHeaders(
              Response.json({
                origin: origin.origin,
                directory: root,
                scope,
                history,
                shared: input.desktop,
                managed: !!broker,
                revision,
                protocol,
              }),
            )
          return responseHeaders(new Response(null, { status: 404 }))
        }
        if (!["GET", "HEAD"].includes(request.method)) return responseHeaders(new Response(null, { status: 405 }))
        return responseHeaders(await channel.serve(request, path))
      },
      error() {
        return responseHeaders(new Response(null, { status: 503 }))
      },
    })
    signal.throwIfAborted()
    const origin = new URL(input.remote ?? "http://127.0.0.1:" + gateway.port)
    const access = createWebAccess(origin)
    const oauth = createOAuth(origin, access.grant, undefined, operator?.providers ?? oauthClients(origin, saved))
    const pairing = !input.remote || !oauth.providers.length
    if (input.container) {
      const boot = randomUUID()
      // Compose publishes the gateway only on loopback. Never print a pairing secret to container logs.
      control = Bun.serve({
        unix: "/tmp/efp-control.sock",
        development: false,
        maxRequestBodySize: 1024,
        async fetch(request) {
          if (request.method !== "POST" || request.body) return new Response(null, { status: 403 })
          const path = new URL(request.url).pathname
          if (path === "/client") {
            const status = feed ? await feed.status() :
              { ...clientIdentity(await bundled.current()), channel: "disabled", selected: null }
            return Response.json({ ...status, boot, server: process.env.EFP_REVISION })
          }
          if (path === "/pair") return pairing ? new Response(access.issue()) : new Response(null, { status: 403 })
          if (path !== "/revoke") return new Response(null, { status: 404 })
          access.revokeAll()
          oauth.cancel()
          return new Response("Revoked")
        },
      })
      console.info("EFP Web", origin.origin, pairing ? "· docker compose exec web efp-pair" : "· owner login only")
    } else if (input.desktop) {
      console.info(JSON.stringify({ origin: origin.origin, code: access.issue(), desktopCode: access.desktopCode() }))
      terminal = createInterface({ input: process.stdin, terminal: false })
      terminal.on("line", (line) => {
        if (signal.aborted || (line !== "revoke" && line !== "pair")) return
        if (line === "revoke") {
          access.revokeAll()
          oauth.cancel()
        }
        console.info(JSON.stringify({ code: access.issue() }))
      })
    } else {
      const issue = () => console.info("EFP pairing code (5 min)", access.issue())
      console.info("EFP Web", origin.origin)
      console.info("Loopback listener", "127.0.0.1:" + gateway.port)
      console.info("Type revoke to end all sessions or stop to close this workspace.")
      if (pairing) {
        console.info("Type pair to issue another single-use code.")
        issue()
      }
      terminal = createInterface({ input: process.stdin, terminal: false })
      terminal.on("line", (input) => {
        if (input.trim() === "pair" && pairing && !signal.aborted) issue()
        if (input.trim() === "revoke") {
          access.revokeAll()
          oauth.cancel()
        }
        if (input.trim() === "stop") stop()
      })
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
    }
    if (cli.signal.aborted) throw new Error(cliExited)
  } finally {
    stop()
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    terminal?.close()
    try {
      await Promise.all([control?.stop(true), gateway && closeGateway(gateway)])
    } finally {
      await Promise.all([cli.close(), feed?.dispose()]).finally(() => managed?.close())
    }
  }
}

try {
  await start()
  process.exit(0)
} catch (error) {
  const message = error instanceof Error ? error.message : ""
  const safe =
    message === cliExited ||
    /^(Build the EFP|Specify |Invalid Web|Use a canonical|Select the project|The project overlaps|Web profile)/.test(
      message,
    )
  console.error(
    safe ? message : "Unable to start EFP Web. Check the directory, local model settings and available port.",
  )
  process.exitCode = 1
}
