import { app, BrowserWindow, dialog } from "electron"
import { Effect, Schedule } from "effect"
import { latestDemoUpdate } from "../../../script/efp-demo-release.mjs"
import { nativeT } from "../native/translations"
import type { ApplicationLifecycle } from "./index"

/** Watches the local release directory for a complete newer build. */
export const runDemoUpdate = Effect.fnUntraced(function* (registry: string | undefined, lifecycle: ApplicationLifecycle.Interface) {
  if (registry === "") return
  let offered: string | undefined
  const check = () => latestDemoUpdate(registry, app.getVersion(), process.execPath)
  const poll = Effect.gen(function* () {
    const window = BrowserWindow.getFocusedWindow()
    if (!window || lifecycle.state().status !== "running") return
    const release = yield* Effect.tryPromise(check)
    if (!release || release.version === offered || window.isDestroyed() || !window.isFocused()) return

    offered = release.version
    const { response } = yield* Effect.tryPromise(() => dialog.showMessageBox(window, {
      type: "info",
      message: nativeT("desktop.efpDemoUpdate.message", { version: release.version }),
      detail: nativeT("desktop.efpDemoUpdate.detail"),
      buttons: [nativeT("desktop.efpDemoUpdate.restart"), nativeT("desktop.efpDemoUpdate.later")],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }))
    if (response !== 0 || lifecycle.state().status !== "running") return

    // The operator may have withdrawn the release while the dialog was open.
    const next = yield* Effect.tryPromise(check)
    if (next && next.version === release.version && next.executable === release.executable)
      lifecycle.relaunchTo(next.executable)
  })
  yield* poll.pipe(Effect.catch(() => Effect.void), Effect.repeat(Schedule.spaced("15 seconds")))
})
