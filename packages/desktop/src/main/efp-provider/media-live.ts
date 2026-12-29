import type { DatabaseSync } from "node:sqlite"
import { BrowserWindow, dialog, nativeImage } from "electron"
import { nativeT } from "../native/translations"
import { getMainWindows } from "../windows"
import type { MediaHost, MediaProposal } from "./media"
import { veniceOrigin } from "./media-venice-policy"

const captions = {
  edit: "desktop.efpMedia.edit",
  video: "desktop.efpMedia.video",
  generate: "desktop.efpMedia.generate",
} as const

/** Only registered editor windows may handle consent for a regular Desktop broker. */
async function confirm(proposal: MediaProposal, signal: AbortSignal) {
  // The provider lookup can finish while the user is in another app. Only an unambiguous,
  // visible editor can host consent. Never use a popup or pick between background editors.
  const windows = getMainWindows().filter((win) => win.isVisible() && !win.isMinimized())
  const focused = BrowserWindow.getFocusedWindow()
  const parent = focused ? windows.find((win) => win === focused) : windows.length === 1 ? windows[0] : undefined
  return parent ? ask(parent, proposal, signal) : false
}

/** Pin consent to this gateway's project and window without enabling renderer IPC or a fallback editor. */
export function sharedMediaConsent(parent: BrowserWindow, origin: string, project: string): MediaHost["confirm"] {
  const available = () => {
    if (parent.isDestroyed() || !parent.isVisible() || parent.isMinimized() || parent.webContents.isDestroyed()) return false
    const url = URL.parse(parent.webContents.mainFrame.url)
    return url?.origin === origin && !url.pathname.startsWith("/efp/") && !parent.webContents.isLoadingMainFrame()
  }
  return async (proposal, signal) => {
    if (signal.aborted || proposal.input.project !== project || !available()) return false
    const frame = parent.webContents.mainFrame
    const contents = parent.webContents
    const lifetime = new AbortController()
    const cancel = () => lifetime.abort()
    parent.once("closed", cancel)
    parent.once("hide", cancel)
    parent.once("minimize", cancel)
    contents.once("render-process-gone", cancel)
    contents.once("did-start-navigation", cancel)
    try {
      const approval = await ask(parent, proposal, AbortSignal.any([signal, lifetime.signal]))
      return approval && !lifetime.signal.aborted && !signal.aborted && available() && contents.mainFrame === frame
    } finally {
      parent.off("closed", cancel)
      parent.off("hide", cancel)
      parent.off("minimize", cancel)
      contents.off("render-process-gone", cancel)
      contents.off("did-start-navigation", cancel)
    }
  }
}

/** Show the exact outgoing description, charge estimate, model and optional local attachment before dispatch. */
async function ask(parent: BrowserWindow, { input, usd, model, settings }: MediaProposal, signal: AbortSignal) {

  if (parent.isDestroyed() || !parent.isVisible() || signal.aborted) return false
  const source = input.image ? nativeImage.createFromBuffer(Buffer.from(input.image, "base64")) : undefined

  if (source?.isEmpty()) return false
  const title = nativeT("desktop.efpMedia.title")
  const message = input.resume ? nativeT("desktop.efpMedia.resume") : nativeT(captions[input.operation], { usd })
  const file = input.path ? nativeT("desktop.efpMedia.source", { path: input.path }) : nativeT("desktop.efpMedia.noSource")

  const detail = [
    veniceOrigin,
    model + " · " + input.effort + " · " + settings,
    nativeT("desktop.efpMedia.context", { project: input.project, session: input.session }),
    ...(input.resume ? [nativeT("desktop.efpMedia.resumeNotice", { usd })] : [
      file,
      nativeT("desktop.efpMedia.notice"),
      "",
      nativeT("desktop.efpMedia.instruction"),
      JSON.stringify(input.instruction),
    ]),
  ].join("\n")

  const result = await dialog.showMessageBox(parent, {
    type: "question", title, message, detail,
    ...(source && { icon: source.resize(source.getSize().width >= source.getSize().height ? { width: 96 } : { height: 96 }) }),
    buttons: [nativeT("desktop.efpMedia.cancel"),
      input.resume ? nativeT("desktop.efpMedia.retrieve") : nativeT("desktop.efpMedia.send", { usd })],
    noLink: true, cancelId: 0, defaultId: 0, signal,
  })

  return result.response === 1 && !signal.aborted && !parent.isDestroyed()
}

/** Store an irreversible reservation, not the prompt, upstream ticket, credential or local path. */
export function mediaHost(database: <T>(use: (db: DatabaseSync) => T) => T | null): MediaHost {
  return {
    confirm,
    reserve: (job, model, usd) => database(db => {
      db.exec("CREATE TABLE IF NOT EXISTS efp_media_jobs (" +
        "job TEXT PRIMARY KEY, model TEXT NOT NULL, estimate_usd REAL NOT NULL, status TEXT NOT NULL, " +
        "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")

      const statement = db.prepare("INSERT INTO efp_media_jobs (job, model, estimate_usd, status) " +
        "VALUES (?, ?, ?, 'queued') ON CONFLICT(job) DO NOTHING")

      return statement.run(job, model, usd).changes === 1
    }) === true,
    mark: (job, state) => {
      const updated = database(db => db.prepare(
        "UPDATE efp_media_jobs SET status = ? WHERE job = ? AND status IN ('queued', 'running')",
      ).run(state, job))

      if (updated?.changes !== 1) throw new Error("Missing media reservation")
    },
  }
}
