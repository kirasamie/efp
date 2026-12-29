import { Location } from "@opencode/schema/location"
import { Plugin } from "@opencode/schema/plugin"
import { Option, Redacted, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { mkdir, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startModelRelay, webConfig, type WebModel } from "./sidecar-model"

interface SidecarOptions {
  readonly root: string
  readonly home: string
  readonly model?: WebModel
  readonly broker?: Redacted.Redacted<string>
}

type Child = Bun.Subprocess<"pipe", "pipe", "ignore">
const cli = fileURLToPath(new URL("../../../../cli/", import.meta.url))

/** The stdio server reports only its listening URL in the first JSON line. */
const decodeReady = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ url: Schema.String })))

function contains(parent: string, child: string) {
  const part = path.relative(parent, child)
  return !path.isAbsolute(part) && part !== ".." && !part.startsWith(".." + path.sep)
}

/** The gateway owns the project selection. The CLI profile must stay outside the tree it serves. */
async function profile(options: SidecarOptions) {
  const [root, home] = await Promise.all([realpath(options.root), realpath(options.home)])
  if (
    !path.isAbsolute(options.root) ||
    !path.isAbsolute(options.home) ||
    path.relative(root, options.root) ||
    path.relative(home, options.home) ||
    contains(root, home) ||
    contains(home, root) ||
    !(await stat(root)).isDirectory() ||
    !(await stat(home)).isDirectory()
  ) {
    throw new Error("EFP Web requires separate project and server directories")
  }
  const dirs = {
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_STATE_HOME: path.join(home, "state"),
    APPDATA: path.join(home, "roaming"),
    LOCALAPPDATA: path.join(home, "local"),
    TEMP: path.join(home, "tmp"),
    BUN_INSTALL: path.join(home, "bun"),
  }
  for (const dir of Object.values(dirs)) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (path.relative(dir, await realpath(dir))) throw new Error("Invalid EFP Web profile directory")
  }
  return {
    ...dirs,
    HOME: home,
    USERPROFILE: home,
    OPENCODE_TEST_HOME: home,
    TMP: dirs.TEMP,
    TMPDIR: dirs.TEMP,
    BUN_INSTALL_CACHE_DIR: path.join(dirs.XDG_CACHE_HOME, "bun"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(dirs.XDG_CACHE_HOME, "transpiler"),
  }
}

/** Build a minimal search path without inheriting user tools, proxies, tokens or CLI switches. */
function systemPaths() {
  if (process.platform !== "win32") return { PATH: "/usr/local/bin:/usr/bin:/bin" }
  const windows = process.env.SystemRoot ?? "C:\\Windows"
  const drive = path.parse(windows).root
  const system = path.join(windows, "System32")
  return {
    SystemRoot: windows,
    WINDIR: windows,
    SystemDrive: drive.slice(0, -1),
    ComSpec: path.join(system, "cmd.exe"),
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: [
      system,
      windows,
      path.join(system, "WindowsPowerShell", "v1.0"),
      path.join(drive, "Program Files", "Git", "cmd"),
    ].join(";"),
  }
}

/** Bound the handshake and discard subsequent stdout without reflecting child diagnostics. */
async function ready(child: Child) {
  const reader = child.stdout.getReader()
  const frame = Buffer.alloc(1024)
  let length = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) throw new Error("EFP Web server exited before readiness")
    const newline = value.indexOf(10)
    const bytes = newline === -1 ? value : value.subarray(0, newline)
    if (length + bytes.length > frame.length) throw new Error("Oversized EFP Web readiness frame")
    frame.set(bytes, length)
    length += bytes.length
    if (newline === -1) continue
    const result = decodeReady(frame.toString("utf8", 0, length))
    if (Option.isNone(result)) throw new Error("Invalid EFP Web readiness frame")
    const url = new URL(result.value.url)
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      !Number(url.port) ||
      (result.value.url !== url.origin && result.value.url !== url.origin + "/")
    ) {
      throw new Error("Invalid EFP Web server address")
    }
    reader.releaseLock()
    void child.stdout.pipeTo(new WritableStream()).catch(() => undefined)
    return url
  }
}

/** The CLI publishes this inventory once the location's built-in plugins finish activation. */
const decodePlugins = Schema.decodeUnknownOption(Location.response(Schema.Array(Plugin.Info)))

/** A listening CLI can still return an empty first model snapshot. Wait before accepting browser requests. */
async function readyLocation(endpoint: URL, root: string, authorization: string, signal: AbortSignal) {
  const url = new URL("/api/plugin", endpoint)
  url.searchParams.set("location[directory]", root)
  const required = ["opencode.models.dev", "opencode.config.provider", "opencode.config.policy"]
  for (let delay = 25; ; delay = Math.min(delay * 2, 400)) {
    signal.throwIfAborted()
    const result = await fetch(url, { headers: { authorization }, redirect: "error", proxy: false, signal })
    if (!result.ok) {
      await result.body?.cancel()
      throw new Error("EFP Web location startup failed")
    }
    const plugins = decodePlugins(await result.json())
    if (Option.isNone(plugins) || plugins.value.location.directory !== root) {
      throw new Error("Invalid EFP Web location")
    }
    const inventory = plugins.value.data
    if (inventory.length) {
      const active = inventory.filter((item) => item.source.type === "builtin" && item.state.status === "active")
      if (!required.every((id) => active.some((item) => item.id === id))) {
        throw new Error("EFP Web provider or policy unavailable")
      }
      return
    }
    await Bun.sleep(delay)
  }
}

/** The stdio server exits on EOF. Bound cleanup if the child has stalled during startup or shutdown. */
async function stop(child: Child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const force = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }, 8_000)
  try {
    await child.stdin.end()
  } finally {
    await child.exited.finally(() => clearTimeout(force))
  }
}

/** The private CLI address and credential expire as soon as the child exits or shutdown begins. */
export async function startWebSidecar(options: SidecarOptions) {
  const dirs = await profile(options)
  const password = randomBytes(32).toString("base64url")
  const relay = options.model && startModelRelay(options.model)
  const lifetime = new AbortController()
  const abort = () => lifetime.abort()
  const spawn = () =>
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        '--define=OPENCODE_CHANNEL="efp"',
        "src/index.ts",
        "--print-logs",
        "serve",
        "--stdio",
        ...(options.broker ? ["--efp-desktop-broker"] : []),
        "--hostname",
        "127.0.0.1",
        "--port",
        "0",
      ],
      {
        cwd: cli,
        windowsHide: true,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        onExit: abort,
        env: {
          ...systemPaths(),
          ...dirs,
          BUN_NO_ENV_FILE: "1",
          GIT_TERMINAL_PROMPT: "0",
          OPENCODE_PASSWORD: password,
          OPENCODE_CONFIG_PROJECT_DISABLE: "1",
          OPENCODE_DISABLE_CLAUDE_CODE: "1",
          OPENCODE_DISABLE_MODELS_FETCH: "1",
          OPENCODE_DISABLE_FREE_MODELS: "1",
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          EFP_REQUIRE_VERIFIED_MEDIA_REVERT: "1",
          OPENCODE_CONFIG_CONTENT: webConfig(relay?.model, !!options.broker),
          ...(options.broker ? { EFP_SHARED_POLICY: "1" } : {}),
        },
      },
    )
  try {
    const child = spawn()
    const closeRelay = () => relay?.close()
    void child.exited.finally(abort).finally(closeRelay).catch(() => undefined)
    let closing: Promise<void> | undefined
    const close = () => {
      abort()
      return (closing ??= stop(child).finally(closeRelay))
    }
    const startup = AbortSignal.any([lifetime.signal, AbortSignal.timeout(45_000)])
    try {
      startup.throwIfAborted()
      if (options.broker) {
        child.stdin.write(Redacted.value(options.broker) + "\n")
        await child.stdin.flush()
      }
      const endpoint = await Promise.race([
        ready(child),
        new Promise<never>((_, reject) => {
          startup.addEventListener("abort", () => reject(startup.reason), { once: true })
        }),
      ])
      const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")
      await readyLocation(endpoint, options.root, authorization, startup)
      startup.throwIfAborted()
      return { endpoint, authorization, signal: lifetime.signal, close }
    } catch {
      await close()
      throw new Error("EFP Web server did not become ready")
    }
  } catch {
    await relay?.close()
    throw new Error("Unable to start the EFP Web server")
  }
}
