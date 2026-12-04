import type { WorkflowRun } from "@opencode/schema/efp-workflow"

/** Labels the server's admission state for a Git-pinned run. */
export function workflowRunStatus(status: WorkflowRun["status"]) {
  if (status === "awaiting-input") return "Ожидает уточнения"
  return status === "stopped" ? "Остановлен" : "Принят"
}
