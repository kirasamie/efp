import type { Run, Status } from "./contract"

/** Projects a run snapshot onto the display status of a stage at the given index. */
export function stageStatus(run: Run, index: number): Status {
  if (index < run.cursor) return "passed"

  if (index > run.cursor) return run.phase === "blocked" || run.phase === "stopped" ? "blocked" : "pending"

  if (run.phase === "waiting") return "waiting"

  if (run.phase === "stopped") return "stopped"

  if (run.phase === "blocked") return "failed"

  return run.attempt > 1 ? "retrying" : "active"
}
