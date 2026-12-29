import { BrowserWindow } from "electron"
import { Effect } from "effect"
import { EfpProviderRpcs } from "../../shared/ipc-rpc/efp-provider"
import { IS_EFP_DESKTOP } from "../constants"
import { DesktopProvider } from "../efp-provider/service"
import { activateProvider } from "../efp-provider/activate"
import { IpcPortHandoff } from "../ipc-transport"
import { BackgroundService } from "../service/background-service"
import { localWebClient } from "../service/efp-web-window"
import { getMainWindows } from "../windows"
import { receivesPluginPort } from "../windows/security"
import type { RpcContext } from "./context"

/** Exposes provider operations only to a currently bound EFP settings window on Windows. */
export const efpProviderHandlers = EfpProviderRpcs.toLayer(
  Effect.gen(function* () {
    const handoff = yield* IpcPortHandoff
    const provider = yield* DesktopProvider.Service
    const background = yield* BackgroundService.Service
    const openLocalWeb = localWebClient()

    const authorize = (context: RpcContext) =>
      Effect.suspend(() => {
        if (!IS_EFP_DESKTOP || process.platform !== "win32") return Effect.fail("unavailable" as const)
        const contents = handoff.sender(context.client.id)
        if (!contents || contents.isDestroyed()) return Effect.fail("unavailable" as const)
        const window = BrowserWindow.fromWebContents(contents)
        return window &&
          window.webContents === contents &&
          getMainWindows().includes(window) &&
          receivesPluginPort(window)
          ? Effect.void
          : Effect.fail("unavailable" as const)
      })

    return EfpProviderRpcs.of({
      EfpOpenLocalWeb: (_, context) => authorize(context).pipe(
        Effect.andThen(Effect.tryPromise({ try: openLocalWeb, catch: () => "unavailable" as const })),
      ),
      EfpProviderDirectory: (_, context) => authorize(context).pipe(
        Effect.flatMap(() => provider.directory?.() ?? Effect.fail("unavailable" as const)),
      ),
      EfpProviderSaveRouting: (input, context) => authorize(context).pipe(
        Effect.flatMap(() => provider.saveRouting?.(input) ?? Effect.fail("unavailable" as const)),
      ),
      EfpProviderAgentProfiles: (input, context) => authorize(context).pipe(
        Effect.flatMap(() => provider.agentProfiles?.(input) ?? Effect.fail("unavailable" as const)),
      ),
      EfpProviderRead: (_, context) => authorize(context).pipe(
        Effect.flatMap(() => provider.read()),
        // The renderer only needs availability and revision. The full catalog uses its dedicated RPC.
        Effect.map((profile) => profile && { ...profile, modelIds: profile.modelIds?.slice(0, 15) ?? [] }),
      ),
      EfpProviderSave: (input, context) => authorize(context).pipe(Effect.flatMap(() => provider.save(input))),
      EfpProviderActivate: ({ revision }, context) =>
        authorize(context).pipe(Effect.andThen(activateProvider(revision, provider.read(), background.reconnect))),
      EfpProviderCatalog: ({ revision }, context) =>
        authorize(context).pipe(Effect.flatMap(() => provider.catalog(revision))),
      EfpProviderCatalogSnapshot: ({ revision }, context) =>
        authorize(context).pipe(Effect.andThen(provider.snapshot(revision))),
      EfpProviderConfigureAuto: ({ revision, calibrate }, context) =>
        authorize(context).pipe(Effect.flatMap(() => provider.configureAuto(revision, calibrate))),
      EfpProviderProbe: ({ revision, modelId }, context) =>
        authorize(context).pipe(Effect.flatMap(() => provider.probe(revision, modelId))),
    })
  }),
)
