import { randomUUID } from "node:crypto"
import { createServer } from "node:net"
import { efpLocalWebOrigin as origin, EfpWebLogin } from "@opencode/schema/efp-web"
import { BrowserWindow, type Session } from "electron"
import { Option, Schema } from "effect"
import { isRendererUrl } from "../windows/scheme"

const decodeLogin = Schema.decodeUnknownOption(Schema.fromJsonString(EfpWebLogin))

/** Same-origin blobs may be rendered as assets but never replace the top-level page. */
function allowedPage(input: string) {
  const url = URL.parse(input)
  return url?.protocol === "http:" && url.origin === origin && !url.username && !url.password
}

/** No persistent cookies, Desktop preload, regular session hooks, popups or remote navigations. */
export function sharedWindow() {
  if (isRendererUrl(origin)) throw new Error("Ambiguous renderer origin")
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
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp")
  contents.on("render-process-gone", () => {
    if (!win.isDestroyed()) win.destroy()
  })
  session.setDevicePermissionHandler(() => false)
  session.setPermissionCheckHandler(() => false)
  session.setPermissionRequestHandler((_, __, callback) => callback(false))
  session.on("will-download", (event) => event.preventDefault())
  session.webRequest.onBeforeRequest((request, done) => {
    done({ cancel: URL.parse(request.url)?.origin !== origin })
  })
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-attach-webview", (event) => event.preventDefault())
  contents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame || !allowedPage(event.url)) event.preventDefault()
  })
  contents.on("will-redirect", (event) => {
    if (!allowedPage(event.url)) event.preventDefault()
  })
  return win
}

/** Route speculative connections and proxied WebRTC to a local socket that never reads or forwards traffic. */
export async function restrictWebNetwork(win: BrowserWindow) {
  const session = win.webContents.session
  const deny = createServer(socket => socket.destroy())
  const closed = () => {
    if (deny.listening) deny.close()
  }
  const unavailable = () => {
    if (!win.isDestroyed()) win.destroy()
  }
  deny.on("error", unavailable)
  win.once("closed", closed)
  await new Promise<void>((resolve, reject) => {
    deny.once("error", reject)
    deny.listen(0, "127.0.0.1", () => {
      deny.off("error", reject)
      resolve()
    })
  })
  const address = deny.address()
  if (win.isDestroyed() || !address || typeof address === "string") {
    closed()
    throw new Error("Missing Web network guard")
  }
  deny.unref()
  await session.setProxy({
    mode: "fixed_servers",
    proxyRules: "127.0.0.1:" + address.port,
    proxyBypassRules: "<-loopback>;" + origin,
  })
  const rejected = "PROXY 127.0.0.1:" + address.port
  if (await session.resolveProxy(origin) !== "DIRECT" ||
    await session.resolveProxy("https://efp.invalid") !== rejected ||
    await session.resolveProxy("http://127.0.0.1:1") !== rejected)
    throw new Error("Unexpected Web route")
}

/** Check for an EFP pairing form with a bounded public request before showing the window. */
async function supportsPairing(session: Session, signal: AbortSignal) {
  const response = await session.fetch(origin + "/efp/login", {
    signal, credentials: "omit", redirect: "error", cache: "no-store",
  })
  const stream = response.body?.getReader()
  if (!stream) return false
  try {
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json" ||
      response.headers.get("x-content-type-options") !== "nosniff" || response.headers.get("x-frame-options") !== "DENY")
      return false
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const part = await stream.read()
      if (part.done) break
      size += part.value.length
      if (size > 1024) return false
      chunks.push(part.value)
    }
    const result = decodeLogin(Buffer.concat(chunks).toString("utf8"))
    return Option.isSome(result) && result.value.pairing
  } finally {
    await stream.cancel().catch(() => undefined)
  }
}

/** Focus an existing external client or open a fresh isolated session. The host process is never ours to stop. */
export function localWebClient() {
  let active: BrowserWindow | undefined
  let pending: Promise<void> | undefined

  async function connect() {
    const win = sharedWindow()
    const signal = AbortSignal.timeout(12_000)
    const close = () => {
      if (!win.isDestroyed()) win.destroy()
    }
    signal.addEventListener("abort", close, { once: true })
    try {
      const { session } = win.webContents
      await restrictWebNetwork(win)
      if (!await supportsPairing(session, signal)) throw new Error("Local pairing unavailable")
      await win.loadURL(origin + "/")
      signal.throwIfAborted()
      if (!allowedPage(win.webContents.getURL())) throw new Error("Unexpected Web origin")
      active = win
      win.once("closed", () => {
        if (active === win) active = undefined
      })
      win.show()
    } catch (error) {
      close()
      throw error
    } finally {
      signal.removeEventListener("abort", close)
    }
  }

  return async () => {
    if (pending) return pending
    if (active && !active.isDestroyed()) {
      if (active.isMinimized()) active.restore()
      active.show()
      active.focus()
      return
    }
    pending = connect()
    try {
      await pending
    } finally {
      pending = undefined
    }
  }
}
