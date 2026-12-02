export type View = "pipeline" | "agents" | "debug" | "runs" | "events" | "report" | "demo-runs" | "mvp"

/** Resolves the current page and preserves old journal links. */
export function resolveView(value: string | null, hash: string): View {
  if (
    value === "agents" ||
    value === "debug" ||
    value === "runs" ||
    value === "events" ||
    value === "report" ||
    value === "demo-runs" ||
    value === "mvp"
  )
    return value

  return hash === "#journal" ? "debug" : "pipeline"
}

/** Builds a direct link to a run or one of its pages. */
export function runHref(runId: string, view: View = "pipeline") {
  const query = new URLSearchParams({ run: runId })

  if (view !== "pipeline") query.set("view", view)

  return `?${query}`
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
