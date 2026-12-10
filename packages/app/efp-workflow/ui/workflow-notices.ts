import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import type { CodeExecution } from "../model/code-execution-client"
import type { LiveStageId } from "./live-stages"

/** Notifies about a newly observed decision request, leaving historical snapshots quiet. */
export function clarificationNotice(previous: WorkflowRun["status"] | undefined, next: WorkflowRun["status"]) {
  return previous !== undefined && previous !== "awaiting-input" && next === "awaiting-input"
}

/** Locates a new execution failure in its stage without replaying the initial receipt. */
export function executionFailureStage(previous: CodeExecution | undefined, next: CodeExecution): LiveStageId | undefined {
  if (!previous || previous.status === "failed" || next.status !== "failed" || next.failure === "unsupported-task") return
  if (next.failure === "review-rejected" || next.failure === "review-unavailable" || previous.phase === "reviewing")
    return "review"
  if (next.failure === "analysis-unavailable" || next.failure === "documentation-not-requested" || previous.phase === "analysing")
    return "analysis"
  return "code"
}
