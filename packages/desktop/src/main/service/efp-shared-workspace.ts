import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { app, BrowserWindow, dialog, Menu } from "electron"
import { Cause, Effect, Option, Redacted, Schema } from "effect"
import { openModelBroker } from "../efp-provider/broker"
import { sharedMediaConsent } from "../efp-provider/media-live"
import { DesktopProvider } from "../efp-provider/service"
import type { SharedSettings } from "../lifecycle/shared-settings"
import { nativeT } from "../native/translations"
import { isRendererUrl } from "../windows/scheme"
import { closeLease } from "./efp-managed-sidecar"

const origin = "http://127.0.0.1:4319"
const code = Schema.String.check(Schema.isPattern(/^[\w-]{32}$/))
const decodeCode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ code })), {
  onExcessProperty: "error",
})
/** A child may report readiness only for the local origin reserved by this launch. */
const decodeReady = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ origin: Schema.Literal(origin), code, desktopCode: code })),
)

/** Match the normal Desktop sidecar contract without copying any stored provider credentials. */
const bootstrap = Effect.fnUntraced(function* (win: BrowserWindow, project: string) {
  const provider = yield* DesktopProvider.Service
  const profile = yield* provider.read()
  if (!profile) return null
  const modelIds = profile.modelIds ?? []
  const modelId = profile.modelId ?? modelIds[0]
  if (!modelId) return null
  const broker = yield* openModelBroker(sharedMediaConsent(win, origin, project))
  return {
    url: broker.url,
    token: Redacted.value(broker.token),
    revision: profile.revision,
    modelId,
    modelIds: profile.modelId === null ? modelIds.slice(1) : modelIds,
    autoModels: profile.autoModels,
    autoWorkerModels: profile.autoWorkerModels,
    autoReviewModels: profile.autoReviewModels,
  }
})

function contains(parent: string, child: string) {
  const part = relative(parent, child)
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep)
}

/** Resolve the checkout from Electron's app root, independently of the bundled chunk's location. */
function launch({ root, env }: SharedSettings) {
  if (!/^[a-z]:[\\/]/i.test(root) || isRendererUrl(origin)) throw new Error("Invalid shared project")
  const project = realpathSync(root)
  const desktop = realpathSync(app.getAppPath())
  const checkout = resolve(desktop, "../..")
  if (desktop !== join(checkout, "packages/desktop")) throw new Error("Invalid Desktop checkout")
  const workspace = dirname(checkout)
  const server = join(checkout, "packages/core/script/efp/web/server.ts")
  const bun = join(workspace, ".tools/node_modules/bun/bin/bun.exe")
  const privateDirs = [
    checkout,
    join(workspace, ".local"),
    join(workspace, ".tools"),
    app.getPath("userData"),
    app.getPath("sessionData"),
    process.env.XDG_DATA_HOME,
    process.env.XDG_CONFIG_HOME,
    process.env.XDG_STATE_HOME,
  ]
  for (const dir of privateDirs) {
    if (!dir) continue
    const canonical = realpathSync(dir)
    if (contains(project, canonical) || contains(canonical, project)) throw new Error("Private profile overlap")
  }
  const child = spawn(bun, ["--no-env-file", "--no-install", server, project, "--desktop-stdio"], {
    windowsHide: true,
    cwd: checkout,
    stdio: "pipe",
    env: { ...env, BUN_NO_ENV_FILE: "1" },
  })
  // Subscribe immediately. A missing executable can fail before the display fiber gets to run.
  const stopped = new Promise<void>((done) => {
    const finish = () => done()
    child.on("error", finish)
    child.once("close", finish)
    child.stdin.on("error", finish)
  })
  child.stderr.resume()
  return { child, stopped, project }
}

/** Read one response for one outstanding request. No codes or subprocess output enter diagnostics. */
async function exchange(child: ChildProcessWithoutNullStreams, command: string) {
  child.stdin.write(command + "\n")
  let bytes = Buffer.alloc(0)
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk) || bytes.length + chunk.length > 1024) break
    bytes = Buffer.concat([bytes, chunk])
    const end = bytes.indexOf(10)
    if (end < 0) continue
    if (end !== bytes.length - 1) break
    return bytes.toString("utf8", 0, end)
  }
  throw new Error("Invalid workspace response")
}

/** Bind a single-use native menu to the private stdin lease. It exposes no control API to the page. */
function pairingMenu(win: BrowserWindow, child: ChildProcessWithoutNullStreams) {
  let pending = false
  const request = async (command: "pair" | "revoke") => {
    if (pending || win.isDestroyed() || child.exitCode !== null) return
    pending = true
    const deadline = setTimeout(() => child.kill(), 10_000)
    try {
      const result = decodeCode(await exchange(child, command))
      clearTimeout(deadline)
      if (Option.isNone(result)) throw new Error("Invalid pairing response")
      if (!win.isDestroyed()) await showCode(win, result.value.code)
    } catch {
      // A broken control channel cannot safely associate subsequent replies with commands.
      child.kill()
    } finally {
      clearTimeout(deadline)
      pending = false
    }
  }
  win.setMenu(
    Menu.buildFromTemplate([
      {
        label: nativeT("desktop.efpShared.title"),
        submenu: [
          { label: nativeT("desktop.efpShared.pair"), click: () => void request("pair") },
          { label: nativeT("desktop.efpShared.revoke"), click: () => void request("revoke") },
        ],
      },
    ]),
  )
}

function showCode(win: BrowserWindow, value: string) {
  return dialog.showMessageBox(win, {
    title: nativeT("desktop.efpShared.title"),
    message: nativeT("desktop.efpShared.hint"),
    detail: origin + "\n\n" + value,
    noLink: true,
  })
}

/** No persistent cookies, Desktop preload, regular session hooks, popups or remote navigations. */
function sharedWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: false,
    webPreferences: {
      partition: "efp-web-" + randomUUID(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false,
      spellcheck: false,
      webSecurity: true,
    },
  })
  win.removeMenu()
  const contents = win.webContents
  const session = contents.session
  session.setPermissionCheckHandler(() => false)
  session.setPermissionRequestHandler((_, __, callback) => callback(false))
  session.on("will-download", (event) => event.preventDefault())
  session.webRequest.onBeforeRequest((request, done) => {
    done({ cancel: URL.parse(request.url)?.origin !== origin })
  })
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-attach-webview", (event) => event.preventDefault())
  contents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame || URL.parse(event.url)?.origin !== origin) event.preventDefault()
  })
  contents.on("will-redirect", (event) => {
    if (URL.parse(event.url)?.origin !== origin) event.preventDefault()
  })
  return win
}

/** The gateway closes with its isolated Desktop window, even while the normal Desktop remains in use. */
const shared = Effect.fnUntraced(function* (settings: SharedSettings) {
  const win = yield* Effect.acquireRelease(Effect.try(sharedWindow), (window) =>
    Effect.sync(() => {
      if (!window.isDestroyed()) window.destroy()
    }),
  )
  const { child, stopped, project } = yield* Effect.acquireRelease(
    Effect.try(() => launch(settings)),
    (lease) => Effect.promise(() => closeLease(lease.child)),
  )
  const exited = Effect.promise(() => stopped).pipe(Effect.andThen(Effect.fail(new Error("Workspace stopped"))))
  const display = Effect.gen(function* () {
    const payload = yield* bootstrap(win, project)
    const ready = yield* Effect.tryPromise(() => exchange(child, JSON.stringify(payload))).pipe(
      Effect.timeout("60 seconds"),
      Effect.map(decodeReady),
    )
    if (Option.isNone(ready) || ready.value.code === ready.value.desktopCode)
      return yield* Effect.fail(new Error("Invalid workspace response"))
    yield* Effect.tryPromise(async () => {
      await win.webContents.session.setProxy({ mode: "direct" })
      await win.loadURL(origin + "/efp/desktop", { extraHeaders: "X-Efp-Desktop: " + ready.value.desktopCode + "\r\n" })
      const current = new URL(win.webContents.getURL())
      if (current.origin !== origin || current.pathname.startsWith("/efp/")) throw new Error("Workspace pairing failed")
      pairingMenu(win, child)
      win.show()
      await showCode(win, ready.value.code)
    })
    yield* Effect.callback<void>((resume) => {
      const finish = () => resume(Effect.void)
      if (win.isDestroyed()) return finish()
      win.once("closed", finish)
      return Effect.sync(() => {
        win.off("closed", finish)
      })
    })
  })
  yield* Effect.raceFirst(exited, display)
})

/** Failure of the opt-in workspace leaves the existing Desktop and its unrelated sessions intact. */
export function runSharedWorkspace(settings: SharedSettings) {
  return shared(settings).pipe(
    Effect.scoped,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() =>
            dialog.showErrorBox(nativeT("desktop.efpShared.title"), nativeT("desktop.efpShared.failed")),
          ),
    ),
  )
}
