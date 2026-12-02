/** Tracks the observable phases of a local routing request. */
export type RoutingRequest<A> =
  | { readonly type: "idle" }
  | { readonly type: "loading"; readonly id: string }
  | { readonly type: "ready"; readonly value: A }
  | { readonly type: "failed" }
  | { readonly type: "disposed" }

/** Carries attempt IDs on completions so obsolete results cannot update the panel. */
export type RoutingRequestEvent<A> =
  | { readonly type: "start"; readonly id: string }
  | { readonly type: "success"; readonly id: string; readonly value: A }
  | { readonly type: "failure"; readonly id: string }
  | { readonly type: "reset" }
  | { readonly type: "dispose" }

/** Advances a request and ignores duplicate starts and stale completions. */
export function transitionRoutingRequest<A>(
  state: RoutingRequest<A>,
  event: RoutingRequestEvent<A>,
): RoutingRequest<A> {
  if (state.type === "disposed") return state
  if (event.type === "dispose") return { type: "disposed" }
  if (event.type === "reset") return state.type === "idle" ? state : { type: "idle" }
  if (event.type === "start") return state.type === "loading" ? state : { type: "loading", id: event.id }
  if (state.type !== "loading" || state.id !== event.id) return state
  return event.type === "success" ? { type: "ready", value: event.value } : { type: "failed" }
}

/** Derives visible data and request feedback from the current phase. */
export function routingRequestView<A>(state: RoutingRequest<A>) {
  return {
    pending: state.type === "loading",
    error: state.type === "failed",
    value: state.type === "ready" ? state.value : undefined,
  }
}
