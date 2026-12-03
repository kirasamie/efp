import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import type { Run, Scenario } from "../model/contract"

export const scenarioLabels: Record<Scenario, string> = {
  success: "Штатный выпуск",
  clarify: "Уточнение требований",
  timeout: "Таймаут и повтор",
  regression: "Регрессия на develop",
  stale: "Расхождение SHA",
}

export const phaseLabels: Record<Run["phase"] | "new", string> = {
  new: "Готов к запуску",
  ready: "На паузе",
  waiting: "Нужно решение",
  stopped: "Остановлен",
  blocked: "Заблокирован",
  done: "Выпуск завершён",
}

/** Separates runs that have never started from paused runs. */
export function runStatus(run: Run) {
  return run.phase === "ready" && run.events.length === 0 ? "new" : run.phase
}

/** Gives incomplete, paused, and terminal runs distinct labels. */
export function runLabel(run: Run) {
  return phaseLabels[runStatus(run)]
}

/** Labels the server's admission state for a Git-pinned run. */
export function workflowRunStatus(status: WorkflowRun["status"]) {
  if (status === "awaiting-input") return "Ожидает уточнения"
  return status === "stopped" ? "Остановлен" : "Принят"
}
