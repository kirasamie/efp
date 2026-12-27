import { Session } from "@opencode/schema/session"
import { createSignal, onCleanup, untrack } from "solid-js"
import { NEW_SESSION_CREATE_TIMEOUT_MS } from "./machine"
import { transitionWorkspace, type WorkspaceEvent, type WorkspaceState } from "./workspace-session-machine"

/** Opens an empty session in its own tab without submitting or replacing the draft. */
export function createWorkspaceSession(input: {
  directory: string
  create: (request: { id: Session.ID; location: { directory: string } }) => Promise<unknown>
  open: (id: Session.ID) => void
}) {
  const [state, setState] = createSignal<WorkspaceState>({ type: "idle" })
  let timer: ReturnType<typeof setTimeout> | undefined

  const dispatch = (event: WorkspaceEvent) => {
    const current = untrack(state)
    const next = transitionWorkspace(current, event)
    if (next === current) return
    clearTimeout(timer)
    setState(next)
    if (next.type === "opened") return input.open(next.id)
    if (next.type !== "opening") return

    const id = next.id
    timer = setTimeout(() => dispatch({ type: "timeout", id }), NEW_SESSION_CREATE_TIMEOUT_MS)
    void Promise.try(() => input.create({ id, location: { directory: input.directory } })).then(
      () => dispatch({ type: "created", id }),
      () => dispatch({ type: "failed", id }),
    )
  }

  onCleanup(() => dispatch({ type: "dispose" }))
  return {
    status: () => state().type,
    start: () => dispatch({ type: "start", id: Session.ID.create() }),
  }
}
