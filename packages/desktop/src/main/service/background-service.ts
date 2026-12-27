import { app } from "electron"
import type { Endpoint } from "@opencode/client/service"
import { Context, Effect, Exit, FileSystem, Layer, Option, Path, Schema, Scope } from "effect"
import { SidecarChanged } from "../../shared/ipc-rpc/events"
import { CHANNEL, IS_EFP_DESKTOP } from "../constants"
import { DesktopProvider } from "../efp-provider/service"
import { emitIpcEvent } from "../ipc-events"
import { ApplicationLifecycle } from "../lifecycle"
import { endsApp } from "../lifecycle/machine"
import { Shutdown } from "../lifecycle/shutdown"
import { getMainWindows } from "../windows"
import { BackgroundServiceMachine } from "./background-service-machine"
import { cleanStages } from "./cli-stages"
import { keptStages, serviceVersion, shouldRetryEnsure } from "./cli-version"
import { DesktopCli } from "./desktop-cli"
import { getKeepServiceRunning } from "./keep-running"
import { SidecarCredentials } from "./sidecar-credentials"
import { startEfpManagedSidecar } from "./efp-managed-sidecar"
import { takeSidecarProbe } from "./sidecar-probe"

export * as BackgroundService from "./background-service"

const RegisteredService = Schema.Struct({ version: Schema.optional(Schema.String) })

export interface Interface {
  readonly connection: Effect.Effect<SidecarCredentials.Data>
  readonly reconnect: Effect.Effect<SidecarCredentials.Data>
}

export class Service extends Context.Service<Service, Interface>()("opencode/desktop/BackgroundService") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path | DesktopCli.Service>()
    const lifecycle = yield* ApplicationLifecycle.Service
    const shutdown = yield* Shutdown.Service
    const provider = yield* DesktopProvider.Service
    const owner = yield* Scope.Scope
    let lease: Scope.Closeable | undefined
    const destructiveReconnect = IS_EFP_DESKTOP && process.platform === "win32"

    /** Retires the EFP app-owned process before another contender can open the same profile. */
    const closeLease = Effect.suspend(() => {
      const current = lease
      lease = undefined
      return current ? Scope.close(current, Exit.void) : Effect.void
    })
    const connect = (mode: BackgroundServiceMachine.ConnectMode) =>
      Effect.gen(function* () {
        if (destructiveReconnect && mode === "reconnect") SidecarCredentials.clear()
        yield* closeLease
        if (!destructiveReconnect) return yield* ensure(mode)

        const profile = yield* provider.read().pipe(Effect.orElseSucceed(() => null))
        if (!profile) return yield* ensure(mode)
        const modelIds = profile.modelIds ?? []
        const modelId = profile.modelId ?? modelIds[0]
        if (!modelId) return yield* ensure(mode)

        // The previous EFP implementation retained a registered service. Stop it before the
        // new app-owned process opens the same SQLite profile.
        const setup = yield* prepare(mode)
        yield* Effect.tryPromise(() => setup.client.Service.stop({ file: setup.file, pty: "clear" }))
        const current = yield* Scope.fork(owner)
        lease = current
        return yield* startEfpManagedSidecar(setup.cli.command, {
          revision: profile.revision,
          modelId,
          modelIds: profile.modelId === null ? modelIds.slice(1) : modelIds,
          autoModels: profile.autoModels,
          autoWorkerModels: profile.autoWorkerModels,
          autoReviewModels: profile.autoReviewModels,
        }).pipe(
          Scope.provide(current),
          Effect.onExit((exit) => (Exit.isFailure(exit) ? closeLease : Effect.void)),
          Effect.provideService(DesktopProvider.Service, provider),
        )
      }).pipe(Effect.provide(context))

    const machine = yield* BackgroundServiceMachine.make({
      probe: probe().pipe(Effect.provide(context)),
      ensure: connect,
      reconnectPolicy: destructiveReconnect ? "discard-previous" : "retain-previous",
      publish: (data) => {
        SidecarCredentials.set(data)
        // Every window moves its requests and event stream to the new origin, not only the one that reconnected.
        const event = new SidecarChanged({ url: data.url })
        getMainWindows().forEach((win) => emitIpcEvent(win.webContents, event))
      },
    })

    // The service outlives the app unless the user turned that off. A relaunch or an update handoff keeps it either
    // way: the next app adopts it, or replaces it when its version differs.
    const remove = yield* shutdown.add({
      stop: Effect.suspend(() =>
        endsApp(lifecycle.state()) && (lease !== undefined || !getKeepServiceRunning())
          ? machine.dispose.pipe(Effect.andThen(closeLease), Effect.andThen(stop()), Effect.provide(context))
          : Effect.void,
      ),
      resume: Effect.void,
    })

    yield* Effect.addFinalizer(() => Effect.sync(remove))

    return Service.of({ connection: machine.connection, reconnect: machine.reconnect })
  }),
)

// A compatible service the entry module already found is adopted at once; the machine still verifies it with
// `ensure("initial")` (which also completes a terminal handoff), off the renderer's path.
const probe = Effect.fn("BackgroundService.probe")(function* () {
  const service = yield* Effect.promise(takeSidecarProbe)

  if (!service) return undefined
  const setup = yield* prepare("initial")

  return (yield* adopt(setup, service, true)).credentials
})

const ensure = Effect.fn("BackgroundService.ensure")(function* (mode: BackgroundServiceMachine.ConnectMode) {
  const runFork = Effect.runForkWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>())
  const setup = yield* prepare(mode)

  const run = (version = setup.version) =>
    setup.client.Service.ensure({
      file: setup.file,
      version,
      // Only one child can bind the EFP port. A cold SQLite bootstrap may outlast the normal spawn delay.
      maxContenders: IS_EFP_DESKTOP ? 1 : 2,
      command: [
        ...setup.cli.command,
        "serve",
        "--service",
        ...(IS_EFP_DESKTOP ? ["--hostname", "127.0.0.1", "--port", app.isPackaged ? "28901" : "28902"] : []),
        ...(setup.isolated ? ["--hostname", "0.0.0.0", "--port", String(0x0c0c)] : []),
      ],
      onStart: (reason, previousVersion) =>
        runFork(Effect.logInfo("v2 CLI background service starting", { reason, previousVersion })),
    })

  const service = yield* Effect.tryPromise(() =>
    run().catch((error) => {
      if (!shouldRetryEnsure(setup.version, error instanceof Error ? error.message : String(error))) throw error

      return run(setup.cli.version)
    }),
  )

  const ready = yield* adopt(setup, service, false)

  // Only packaged and isolated builds run a staged copy; any other binary sits in the source tree.
  // Keep both the bundled stage and the running server's stage so its executable stays on disk. This runs only
  // once `Service.ensure` settled which server runs, never for a probed one it may still replace.
  if (mode === "initial" && (app.isPackaged || setup.isolated) && setup.cli.binary && ready.runningVersion)
    runFork(
      cleanStages(setup.cli.binary, { keep: keptStages(setup.cli.version, ready.runningVersion) }).pipe(
        Effect.catch((error) => Effect.logError("failed to clean staged v2 CLIs", { error })),
      ),
    )

  return ready.credentials
})

const stop = Effect.fn("BackgroundService.stop")(function* () {
  const path = yield* Path.Path
  const reuse = !IS_EFP_DESKTOP && !app.isPackaged && process.env.OPENCODE_DESKTOP_REUSE_SERVER === "1"

  // A reused development server belongs to whoever started it.
  if (reuse) return
  const client = yield* Effect.promise(() => import("@opencode/client/service"))
  yield* Effect.logInfo("stopping v2 background service on quit")
  yield* Effect.tryPromise(() => client.Service.stop({ file: serviceFile(path, false), pty: "clear" })).pipe(
    Effect.catch((error) => Effect.logError("failed to stop v2 background service on quit", { error })),
  )
})

const prepare = Effect.fn("BackgroundService.prepare")(function* (mode: BackgroundServiceMachine.ConnectMode) {
  yield* Effect.logInfo("starting v2 background service")
  const path = yield* Path.Path
  const desktopCli = yield* DesktopCli.Service
  const reuse = !IS_EFP_DESKTOP && !app.isPackaged && process.env.OPENCODE_DESKTOP_REUSE_SERVER === "1"
  const isolated = !IS_EFP_DESKTOP && !app.isPackaged && !reuse && process.env.OPENCODE_DESKTOP_ISOLATED_SERVER === "1"
  const cli = yield* desktopCli.resolve
  const version = reuse ? undefined : serviceVersion({ channel: CHANNEL, isolated, mode, version: cli.version })

  if (isolated) process.env.XDG_STATE_HOME = app.getPath("userData")
  const client = yield* Effect.promise(() => import("@opencode/client/service"))

  const file = serviceFile(path, reuse)

  return { cli, client, file, isolated, version }
})

function serviceFile(path: Path.Path, reuse: boolean) {
  if (IS_EFP_DESKTOP) return path.join(app.getPath("userData"), "..", "state", "opencode", "service-efp.json")
  if (reuse) return process.env.OPENCODE_DESKTOP_REUSE_SERVICE_FILE || undefined

  return process.env.OPENCODE_DESKTOP_SERVER_CHANNEL === "local"
    ? path.join(
        process.env.XDG_STATE_HOME ?? path.join(app.getPath("home"), ".local", "state"),
        "opencode",
        "service-local.json",
      )
    : undefined
}

const adopt = Effect.fn("BackgroundService.adopt")(function* (
  setup: Effect.Success<ReturnType<typeof prepare>>,
  service: Endpoint,
  probed: boolean,
) {
  const fs = yield* FileSystem.FileSystem

  if (service.auth?.type !== "basic") throw new Error("V2 CLI background service did not provide authentication")
  const url = new URL(service.url)

  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1"

  const runningVersion = yield* fs.readFileString(setup.file ?? setup.client.fallback()).pipe(
    Effect.map(
      (text) =>
        Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(RegisteredService))(text))?.version,
    ),
    Effect.orElseSucceed(() => undefined),
  )

  yield* Effect.logInfo("v2 CLI background service ready", {
    version: setup.version,
    runningVersion,
    probed,
    ...endpoint(url.origin),
  })

  return {
    credentials: { url: url.origin, password: service.auth.password } satisfies SidecarCredentials.Data,
    runningVersion,
  }
})

function endpoint(url: string | undefined) {
  if (!url || !URL.canParse(url)) return {}
  const parsed = new URL(url)

  return { url, hostname: parsed.hostname, port: parsed.port }
}
