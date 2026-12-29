import type { WebSession } from "./efp-web-client"
import type { DraftOffer } from "./efp-web-drafts"

type Choice = { session: WebSession; offer: DraftOffer | "unavailable" }

/** Do not open the new IndexedDB store before the user decides about existing local drafts. */
export type DraftGate =
  | { type: "pairing" }
  | ({ type: "choice"; failed: boolean } & Choice)
  | ({ type: "working" } & Choice)
  | { type: "ready"; session: WebSession }

export type DraftEvent =
  | { type: "connected"; session: WebSession; offer?: DraftOffer | "unavailable" }
  | { type: "separate" | "confirm" | "copied" | "failed" }

/** Keep the gate closed during copy or lookup and allow retries without creating the target. */
export function transitionDraftGate(state: DraftGate, event: DraftEvent): DraftGate {
  switch (state.type) {
    case "pairing":
      if (event.type !== "connected") return state
      return event.offer
        ? { type: "choice", offer: event.offer, session: event.session, failed: false }
        : { type: "ready", session: event.session }
    case "choice":
      if (event.type === "separate") return { type: "ready", session: state.session }
      if (event.type === "confirm") return { type: "working", session: state.session, offer: state.offer }
      return state
    case "working":
      if (state.offer === "unavailable") {
        if (event.type !== "connected" || state.session !== event.session) return state
        return transitionDraftGate({ type: "pairing" }, event)
      }
      if (event.type === "copied") return { type: "ready", session: state.session }
      if (event.type === "failed") return { type: "choice", session: state.session, offer: state.offer, failed: true }
      return state
    case "ready":
      return state
  }
}

/** Keep the same choice visible across a failed attempt and reject concurrent actions. */
export function draftGateView(state: DraftGate) {
  return {
    session: state.type === "ready" ? state.session : undefined,
    pending: state.type === "choice" || state.type === "working" ? state.session : undefined,
    busy: state.type === "working",
    unavailable: (state.type === "choice" || state.type === "working") && state.offer === "unavailable",
    retry: state.type === "working" && state.offer === "unavailable" ? state.session : undefined,
    copy: state.type === "working" && state.offer !== "unavailable" ? state.offer : undefined,
    dismiss: state.type === "choice" && state.offer !== "unavailable" ? state.offer : undefined,
    failed: state.type === "choice" && state.failed,
  }
}
