import { batch, createSignal, onCleanup, untrack } from "solid-js"
import { isLocalProviderUrl, type ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { efpDesktopAutoModelId, efpDesktopProviderId } from "@opencode/schema/efp-desktop-runtime"
import type { Platform } from "./platform"

/** Local credential availability for the desktop chat. */
export type ProviderConnectionState = "checking" | "activating" | "required" | "model-required" | "available" | "failed"

export type ProviderConnectionEvent =
  | { type: "read"; profile: ProviderProfile | null }
  | { type: "activating" }
  | { type: "applied"; profile: ProviderProfile }
  | { type: "failed" }

/** Detects whether the Desktop service can expose at least one selectable model. */
export function hasSelectableProviderModel(profile: ProviderProfile | null) {
  return !!(profile?.modelId || profile?.modelIds?.length || Object.values(profile?.autoModels ?? {}).some(Boolean))
}

/** Retries failed activations and skips an unchanged, already active route. */
export function shouldActivateProviderConnection(before: ProviderProfile | null, after: ProviderProfile, retry: boolean) {
  return retry || (before?.revision !== after.revision && (hasSelectableProviderModel(before) || hasSelectableProviderModel(after)))
}

/** A successful save wins over any earlier read, including a timed-out read. */
export function transitionProviderConnection(state: ProviderConnectionState, event: ProviderConnectionEvent) {
  switch (event.type) {
    case "activating": return "activating"
    case "failed": return "failed"
    case "read":
      if (state !== "checking") return state

      return connectionFromProfile(event.profile)
    case "applied": return connectionFromProfile(event.profile)
  }
}

/** Distinguishes a missing key from a connected API that needs a model assignment. */
function connectionFromProfile(profile: ProviderProfile | null): ProviderConnectionState {
  if (!profile || (!profile.hasKey && !isLocalProviderUrl(profile.baseUrl))) return "required"

  return hasSelectableProviderModel(profile) ? "available" : "model-required"
}

/** Only the activated combined profile can choose a default for a fresh local chat. */
export function desktopChatDefault(profile: ProviderProfile | null) {
  if (connectionFromProfile(profile) !== "available" || !profile) return
  const effort = (["standard", "low", "high"] as const).find((level) => profile.autoModels?.[level])
  const modelID = effort ? efpDesktopAutoModelId(effort) : profile.modelId ?? profile.modelIds?.[0]

  return modelID ? { providerID: efpDesktopProviderId, modelID } : undefined
}

/** Shares the credential check across chat and settings in one window. */
export function createProviderConnection(api: NonNullable<Platform["efpProvider"]>) {
  const [state, setState] = createSignal<ProviderConnectionState>("checking")
  const [preferred, setPreferred] = createSignal<ReturnType<typeof desktopChatDefault>>()
  const [revision, setRevision] = createSignal<string>()

  const dispatch = (event: ProviderConnectionEvent) => batch(() => {
    if (event.type === "applied" || (event.type === "read" && state() === "checking")) {
      setPreferred(desktopChatDefault(event.profile))
      setRevision(event.profile?.revision)
    }

    return setState((current) => transitionProviderConnection(current, event))
  })

  let generation = 0
  let timeout: ReturnType<typeof setTimeout> | undefined

  // Other windows can replace the built-in server. Ignore older reads and let an in-flight
  // activation in this window publish its own result.
  function refresh() {
    if (untrack(state) === "activating") return
    const current = ++generation
    setState("checking")
    clearTimeout(timeout)

    const finish = (profile: ProviderProfile | null) => {
      if (current !== generation) return
      clearTimeout(timeout)
      dispatch({ type: "read", profile })
    }

    timeout = setTimeout(() => finish(null), 5_000)
    void api.read().then(finish, () => finish(null))
  }

  refresh()
  onCleanup(() => {
    generation++
    clearTimeout(timeout)
  })

  return { state, dispatch, preferred, revision, refresh }
}
