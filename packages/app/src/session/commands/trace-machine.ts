import type { EfpSessionTraceEvent, EfpSessionTracePage } from "@opencode/schema/efp-session-trace"

type History = {
  attempt: number
  through: number | null
  events: readonly EfpSessionTraceEvent[]
}

type State =
  | (History & { status: "loading"; skipped: number })
  | (History & { status: "ready"; more: boolean })
  | (History & { status: "failed" })
  | { status: "disposed" }

export type TraceEvent =
  | { type: "load" }
  | { type: "disposed" }
  | { type: "failed"; attempt: number }
  | { type: "loaded"; attempt: number; page: EfpSessionTracePage }

/** A new dialog always reads the durable log of its own session from the beginning. */
export function startTrace(): State {
  return { status: "loading", attempt: 1, through: null, events: [], skipped: 0 }
}

/** Ignore stale results, preserve the last good cursor on failure and bound automatic empty-page scans. */
export function transitionTrace(state: State, event: TraceEvent): State {
  if (state.status === "disposed") return state

  if (event.type === "disposed") return { status: "disposed" }

  if (event.type === "load") {
    if (state.status === "loading") return state

    return { status: "loading", attempt: state.attempt + 1, through: state.through, events: state.events, skipped: 0 }
  }

  if (state.status !== "loading" || event.attempt !== state.attempt) return state
  const history = { attempt: state.attempt, through: state.through, events: state.events }

  if (event.type === "failed") return { ...history, status: "failed" }

  const page = event.page
  const after = state.through ?? -1
  const through = page.through ?? -1

  if (through < after || (page.more && through === after) || page.events.some((row, i) =>
    row.sequence <= (page.events[i - 1]?.sequence ?? after) || row.sequence > through))
    return { ...history, status: "failed" }

  // The cursor covers filtered events too. Give control back after four scans, even on a very sparse log.
  if (!page.events.length && page.more && state.skipped < 3)
    return { ...state, attempt: state.attempt + 1, through: page.through, skipped: state.skipped + 1 }

  return {
    status: "ready", attempt: state.attempt, through: page.through, more: page.more,
    events: page.events.length ? [...state.events, ...page.events] : state.events,
  }
}

/** Only an active request owns a cursor. Disposing drops all data from the preceding session. */
export function traceView(state: State) {
  return {
    request: state.status === "loading" ? { attempt: state.attempt, after: state.through ?? undefined } : undefined,
    events: state.status === "disposed" ? [] : state.events,
    failed: state.status === "failed",
    more: state.status === "ready" && state.more,
    empty: state.status === "ready" && !state.events.length,
  }
}
