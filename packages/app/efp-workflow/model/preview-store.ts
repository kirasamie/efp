import { Schema } from "effect"
import { RunSnapshot, type Run } from "./contract"
import { steps } from "./stages"
import { newRun, transition } from "./transitions"

/** Data persisted for demo run links and browser reloads in the current tab. */
const PreviewData = Schema.Array(RunSnapshot)

const storageKey = "efp-workflow-demo-v1"

/** Restores valid runs or seeds examples with distinct outcomes. */
export function loadPreviewRuns(): readonly Run[] {
  try {
    const raw = window.sessionStorage.getItem(storageKey)

    if (raw) {
      const runs = Schema.decodeUnknownSync(PreviewData)(JSON.parse(raw))

      if (runs.length && runs.every((run) => run.cursor >= 0 && run.cursor <= steps.length)) return runs
    }
  } catch {
    // The preview is usable with in-memory state when browser storage is unavailable.
  }

  const completed = (run: Run) => transition(transition(run, "approve"), "advance")

  return [
    newRun("demo-1", "success", 5),
    transition(newRun("demo-2", "clarify", 2), "stop"),
    newRun("demo-3", "regression", 9),
    completed(newRun("demo-4", "success", 10)),
  ]
}

/** Saves demo history when storage is available without blocking the current run. */
export function savePreviewRuns(runs: readonly Run[]) {
  try {
    window.sessionStorage.setItem(storageKey, JSON.stringify(runs))
  } catch {
    // Existing run links still work without a reload in this tab.
  }
}
