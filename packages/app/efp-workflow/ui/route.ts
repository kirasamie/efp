export type View = "pipeline" | "runs" | "events" | "report" | "mvp"

/** Resolves the current page and preserves old journal links. */
export function resolveView(value: string | null, hash: string): View {
  if (value === "runs" || value === "events" || value === "report" || value === "mvp") return value
  if (value === "demo-runs") return "runs"
  if (value === "agents") return "report"
  if (value === "history") return "runs"
  if (value === "journal") return "events"
  return value === "debug" || hash === "#journal" ? "events" : "pipeline"
}

/** Builds a direct link to a run or one of its pages. */
export function runHref(runId?: string, view: View = "pipeline") {
  const query = new URLSearchParams()
  if (runId) query.set("run", runId)

  if (view !== "pipeline") query.set("view", view)

  return `?${query}`
}

/** Opens a new draft while keeping the parent attempt addressable. */
export function retryHref(runId: string) {
  return "?" + new URLSearchParams({ retry: runId })
}

/** Links to the real history or one of its persisted runs. */
export function historyHref(runId?: string) {
  const query = new URLSearchParams({ view: "runs" })

  if (runId) query.set("run", runId)

  return `?${query}`
}

/** Links to the real event journal for one persisted run. */
export function eventsHref(runId: string) {
  return runHref(runId, "events")
}

/** Links to the real evidence report for one persisted run. */
export function reportHref(runId: string) {
  return runHref(runId, "report")
}

/** Links to the project roadmap independently of the selected workflow run. */
export function mvpHref() {
  return "?view=mvp"
}
