import { createEffect, createMemo, on } from "solid-js"
import { efpDesktopAutoModelId, efpDesktopProviderId } from "@opencode/schema/efp-desktop-runtime"
import { useModels } from "./models"
import { useData, useServer } from "@/runtime/server/current"
import { ServerConnection } from "@/runtime/server/registry"
import { usePlatform } from "@/runtime/platform/platform"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useServerSDK } from "@/runtime/server/client"

export function useConfiguredModel() {
  const data = useData()
  const location = useWorkspaceLocation()
  const server = useServerSDK()
  const platform = usePlatform()
  const models = useModels()
  const managed = ServerConnection.builtin(useServer().conn) ? platform.efpProviderConnection : undefined
  createEffect(
    on(
      () => [location().directory, server.connection.status()] as const,
      ([directory]) => {
        void data.location.config.sync({ directory }).catch(() => undefined)
      },
    ),
  )
  const documents = () => data.location.config.list({ directory: location().directory })

  const model = createMemo(() => {
    const entry = documents()?.findLast((entry) => entry.type === "document" && entry.info.model !== undefined)
    const model = entry?.type === "document" ? entry.info.model : undefined

    if (!model) return

    if (typeof model !== "string") return { providerID: model.providerID, modelID: model.model, variant: model.variant }
    const [providerID, ...parts] = model.split("/")

    return { providerID, modelID: parts.join("/"), variant: undefined }
  })

  return Object.assign(model, {
    ready: () => documents() !== undefined && managed?.state() !== "checking",
    // Both the new composer and open sessions consult this only after checking explicit choices.
    desktop: () => {
      if (!platform.efpWeb?.managed || location().directory !== platform.efpWeb.directory) return managed?.preferred()
      for (const effort of ["standard", "low", "high"] as const) {
        const preferred = { providerID: efpDesktopProviderId, modelID: efpDesktopAutoModelId(effort) }
        if (models.find(preferred)) return preferred
      }
    },
  })
}
