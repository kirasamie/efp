import { NodeFileSystem, NodePath, NodeRuntime } from "@effect/platform-node"
import { app } from "electron"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect, Layer } from "effect"
import { Plugins } from "./plugin"
import { Ipc } from "./ipc"
import { DesktopProviderLive } from "./efp-provider/live"
import { DesktopProvider } from "./efp-provider/service"
import { runCatalogRefresh } from "./efp-provider/catalog-refresh"
import { IS_EFP_DESKTOP } from "./constants"
import { DesktopInitialization } from "./lifecycle/desktop-initialization"
import { installContextMenu } from "./lifecycle/environment"
import { ApplicationLifecycle } from "./lifecycle"
import { runDemoUpdate } from "./lifecycle/demo-update"
import { demoInstallMarker } from "../../script/efp-demo-release.mjs"
import { runArchiveUpdate } from "./lifecycle/archive-update"
import { archiveSource } from "./lifecycle/archive-source"
import { DesktopLogging } from "./native/logging"
import { BackgroundService } from "./service/background-service"
import { DesktopCli } from "./service/desktop-cli"
import { marks } from "./lifecycle/marks"
import { takeSharedSettings } from "./lifecycle/shared-settings"
import { runSharedWorkspace } from "./service/efp-shared-workspace"

// Everything above has been loaded and evaluated by now; the layers start below.
marks.bundle = Date.now()

const runIpc = Effect.fn("Desktop.runIpc")(function* () {
  const lifecycle = yield* ApplicationLifecycle.Service
  const plugins = yield* Plugins.Service
  marks.layers = Date.now()
  yield* Effect.logInfo("layers ready", { marks })
  const ipc = yield* Ipc.registerIpcHandlers
  // Main GUI plugins start with the window: servers they restore feed the first paint's server
  // list, and menu items they contribute are present at startup. Their heavy modules load lazily on
  // first use.
  yield* Effect.forkScoped(plugins.start)
  if (IS_EFP_DESKTOP && process.platform === "win32") {
    const provider = yield* DesktopProvider.Service
    const shared = takeSharedSettings()
    if (!app.isPackaged && shared) yield* Effect.forkScoped(runSharedWorkspace(shared))
    yield* Effect.forkScoped(runCatalogRefresh(provider.refreshCatalogIfDue))
    if (app.isPackaged) {
      const channel = import.meta.env.EFP_DESKTOP_ARCHIVE_CHANNEL
      const demo = process.env.EFP_DESKTOP_DEMO_RELEASES
      if (channel && demo === undefined && !existsSync(join(dirname(process.execPath), demoInstallMarker.file))) {
        const source = archiveSource(channel, app.getVersion(), process.arch, () => app.getPath("downloads"))
        yield* Effect.forkScoped(runArchiveUpdate(lifecycle).pipe(Effect.provide(source)))
      } else {
        yield* Effect.forkScoped(runDemoUpdate(demo, lifecycle))
      }
    }
  }

  if (lifecycle.restoreWindows().length) ipc.installMenu()
  // The first window's renderer now has its IPC port and is hydrating its stores over it. The crash
  // reporter (spawns a process) and the context menu (a dependency tree) are not worth answering late.
  yield* Effect.sleep("500 millis")
  const logging = yield* DesktopLogging.Service
  yield* logging.startCrashReporter
  yield* installContextMenu
  yield* Effect.callback<void>((resume) => {
    const quit = () => resume(Effect.void)
    app.once("will-quit", quit)

    return Effect.sync(() => app.off("will-quit", quit))
  })
})

runIpc().pipe(
  Effect.provide(Ipc.layer),
  Effect.provide(BackgroundService.layer),
  Effect.provide(DesktopProviderLive),
  Effect.provide(DesktopCli.layer),
  Effect.provide(DesktopInitialization.layer),
  Effect.provide(ApplicationLifecycle.layer),
  Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
  Effect.scoped,
  NodeRuntime.runMain,
)
