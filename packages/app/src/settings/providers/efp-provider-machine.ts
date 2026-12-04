import type { ProviderFailure } from "@opencode/schema/efp-desktop-provider"

/** Messages shown for the current provider settings action. */
type Status = "saved" | "catalogLoaded" | "catalogEmpty" | "probeDone"
type View = { status?: Status; failure?: ProviderFailure }

/** Owns the visible result and the identity of the in-flight action. */
export type ProviderSettingsState =
  | ({ type: "idle" } & View)
  | ({ type: "pending"; attempt: symbol } & View)
  | { type: "disposed" }

type ProviderSettingsEvent =
  | { type: "start"; attempt: symbol }
  | { type: "report"; attempt: symbol; status: Status }
  | { type: "finish"; attempt: symbol; failure?: ProviderFailure }
  | { type: "reset" | "model-changed" | "dispose" }

/** Preserves a successful save while discovery runs and rejects late results from other actions. */
export function transitionProviderSettings(
  state: ProviderSettingsState,
  event: ProviderSettingsEvent,
): ProviderSettingsState {
  if (state.type === "disposed") return state
  if (event.type === "dispose") return { type: "disposed" }
  if (event.type === "start") return state.type === "idle" ? { type: "pending", attempt: event.attempt } : state
  if (event.type === "reset") return state.type === "idle" ? { type: "idle" } : state
  if (event.type === "model-changed")
    return state.type === "idle" && state.status === "probeDone" ? { ...state, status: undefined } : state

  if (state.type !== "pending" || !("attempt" in event) || state.attempt !== event.attempt) return state
  if (event.type === "report") return { ...state, status: event.status }
  return { type: "idle", status: state.status, failure: event.failure }
}
