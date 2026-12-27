import { createSignal, onCleanup } from "solid-js"
import { isLocalProviderUrl, type ProviderProfile } from "@opencode/schema/efp-desktop-provider"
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

/** Shares the credential check across chat and settings in one window. */
export function createProviderConnection(api: NonNullable<Platform["efpProvider"]>) {
  const [state, setState] = createSignal<ProviderConnectionState>("checking")
  const dispatch = (event: ProviderConnectionEvent) => setState((current) => transitionProviderConnection(current, event))
  const finish = (profile: ProviderProfile | null) => dispatch({ type: "read", profile })
  const timeout = setTimeout(() => finish(null), 5_000)
  void api.read().then(finish, () => finish(null)).finally(() => clearTimeout(timeout))
  onCleanup(() => clearTimeout(timeout))
  return { state, dispatch }
}
