import type { Session } from "@opencode/schema/session"

export type WorkspaceState =
  | { type: "idle" | "failed" | "unknown" | "disposed" }
  | { type: "opening" | "opened"; id: Session.ID }

export type WorkspaceEvent =
  | { type: "start" | "created" | "failed" | "timeout"; id: Session.ID }
  | { type: "dispose" }

/** A result can route only the still-mounted checkout that requested this session. */
export function transitionWorkspace(state: WorkspaceState, event: WorkspaceEvent): WorkspaceState {
  if (state.type === "disposed") return state
  if (event.type === "dispose") return { type: "disposed" }
  if (event.type === "start") {
    if (state.type === "opening" || state.type === "opened") return state
    return { type: "opening", id: event.id }
  }
  if (state.type !== "opening" || state.id !== event.id) return state
  if (event.type === "created") return { type: "opened", id: event.id }
  return { type: event.type === "timeout" ? "unknown" : "failed" }
}
