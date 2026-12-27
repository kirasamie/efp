import { BrowserWindow, dialog, shell } from "electron"
import { Effect, Result } from "effect"
import { nativeT } from "../native/translations"
import type { ApplicationLifecycle } from "./index"
import { ArchiveSource } from "./archive-source"
import type { ArchiveRelease } from "./archive-channel"

/** Prompt only from an active window, save on explicit consent and never execute downloaded content. */
const offer = Effect.fnUntraced(function* (
  window: BrowserWindow,
  release: ArchiveRelease,
  running: () => boolean,
) {
  const source = yield* ArchiveSource
  const { response } = yield* Effect.tryPromise(() => dialog.showMessageBox(window, {
    type: "info",
    message: nativeT("desktop.efpDemoUpdate.message", { version: release.version }),
    detail: nativeT("desktop.efpArchive.detail", {
      archive: release.archive, size: Math.ceil(release.size / 1_000_000), sha256: release.sha256,
    }),
    buttons: [nativeT("desktop.efpArchive.download"), nativeT("desktop.efpDemoUpdate.later")],
    defaultId: 1, cancelId: 1, noLink: true,
  }))
  if (response !== 0 || !running()) return { type: "offered", version: release.version } as const

  const progress = (fraction: number) => {
    if (!window.isDestroyed()) window.setProgressBar(fraction)
  }
  const downloaded = yield* source.download(release, progress).pipe(
    Effect.ensuring(Effect.sync(() => progress(-1))),
    Effect.result,
  )
  if (Result.isFailure(downloaded)) {
    const limited = downloaded.failure.reason === "rate-limited"
    if (running()) yield* Effect.tryPromise(() => dialog.showMessageBox(window, {
      type: "warning",
      message: nativeT(limited ? "desktop.efpArchive.busy" : "desktop.efpArchive.failed"),
    }))
    return { type: limited ? "limited" : "failed" } as const
  }
  if (running()) {
    const saved = yield* Effect.tryPromise(() => dialog.showMessageBox(window, {
      type: "info",
      message: nativeT("desktop.efpArchive.saved"),
      detail: nativeT("desktop.efpArchive.savedDetail", { path: downloaded.success }),
      buttons: [nativeT("desktop.efpArchive.show"), nativeT("desktop.efpDemoUpdate.later")],
      defaultId: 1, cancelId: 1, noLink: true,
    }))
    if (saved.response === 0 && running()) shell.showItemInFolder(downloaded.success)
  }
  return { type: "offered", version: release.version } as const
})

type Outcome =
  | { type: "inactive" | "limited" | "failed" | "unchanged" }
  | { type: "offered"; version: string }

/** Rate limits back off for a full interval. A failed download still requires new consent. */
function transition(offered: string | undefined, outcome: Outcome) {
  const delay = outcome.type === "inactive" ? "30 seconds" : outcome.type === "failed" ? "30 minutes" : "6 hours"
  return { offered: outcome.type === "offered" ? outcome.version : offered, delay } as const
}

/** Focus may change while retrieving metadata, so recheck it before presenting the offer. */
const poll = Effect.fnUntraced(function* (lifecycle: ApplicationLifecycle.Interface, offered: string | undefined) {
  const source = yield* ArchiveSource
  const window = BrowserWindow.getFocusedWindow()
  if (!window || lifecycle.state().status !== "running") return { type: "inactive" } as const
  const running = () => !window.isDestroyed() && lifecycle.state().status === "running"
  const result = yield* Effect.result(source.latest)
  if (Result.isFailure(result))
    return { type: result.failure.reason === "rate-limited" ? "limited" : "failed" } as const
  const release = result.success
  if (!release || release.version === offered) return { type: "unchanged" } as const
  if (!running() || !window.isFocused()) return { type: "inactive" } as const
  return yield* offer(window, release, running).pipe(Effect.catch(() => Effect.succeed({ type: "failed" } as const)))
})

/** Poll only when focused. A failed transfer never repeats without another user action. */
export const runArchiveUpdate = Effect.fnUntraced(function* (lifecycle: ApplicationLifecycle.Interface) {
  let offered: string | undefined
  while (true) {
    const next = transition(offered, yield* poll(lifecycle, offered))
    offered = next.offered
    yield* Effect.sleep(next.delay)
  }
})
