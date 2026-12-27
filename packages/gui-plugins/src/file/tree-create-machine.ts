import { editablePath } from "./editor-machine"

export type Entry = { kind: "file" | "directory"; path: string }

export type CreateResult = "created" | "exists" | "unknown" | "limited" | "failed"

type Draft = { parent: string; kind: Entry["kind"]; name: string }

export type CreateState =
  | { status: "idle"; parent: string }
  | (Draft & { status: "editing"; error?: "invalid" | Exclude<CreateResult, "created"> })
  | (Draft & { status: "creating"; attempt: string; path: string })
  | { status: "disposed" }

type Event =
  | { type: "choose"; parent: string }
  | { type: "start"; kind: Entry["kind"] }
  | { type: "name"; name: string }
  | { type: "submit"; attempt: string }
  | { type: "done"; attempt: string; result: CreateResult }
  | { type: "cancel" | "dispose" }

/** Match the workspace tree's directory keys without treating literal POSIX backslashes as separators. */
export function creationFolder(raw: string, root: string) {
  const windows = /^[A-Za-z]:/.test(root) || root.startsWith("\\\\")
  const path = (windows ? raw.replaceAll("\\", "/") : raw).replace(/\/+$/, "")

  return editablePath(path) ? path : ""
}

/** Keep the destination fixed while editing and accept only the response to the claimed write. */
export function transitionCreate(state: CreateState, event: Event): CreateState {
  if (state.status === "disposed") return state

  if (event.type === "dispose") return { status: "disposed" }
  const parent = state.parent

  if (state.status === "idle") {
    if (event.type === "choose") return { status: "idle", parent: event.parent }

    if (event.type === "start") return { status: "editing", parent, kind: event.kind, name: "" }

    return state
  }

  const kind = state.kind
  const name = state.name

  if (state.status === "creating") {
    if (event.type !== "done" || event.attempt !== state.attempt) return state

    if (event.result === "created") return { status: "idle", parent }

    return { status: "editing", parent, kind, name, error: event.result }
  }

  if (event.type === "cancel") return { status: "idle", parent }

  if (event.type === "name") return { status: "editing", parent, kind, name: event.name }

  if (event.type !== "submit") return state
  const path = parent ? parent + "/" + name : name

  if (!name.trim() || /[\/<>?"*|]/.test(name) || !editablePath(path)) return { ...state, error: "invalid" }

  return { status: "creating", parent, name, kind, path, attempt: event.attempt }
}

/** Derive controls and feedback from the current attempt. */
export function createView(state: CreateState) {
  return {
    parent: state.status === "disposed" ? "" : state.parent,
    kind: "kind" in state ? state.kind : undefined,
    name: "name" in state ? state.name : "",
    busy: state.status === "creating",
    error: state.status === "editing" ? state.error : undefined,
  }
}
