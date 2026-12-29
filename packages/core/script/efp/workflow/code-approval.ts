import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import { completeCodeSessions, validCodeAssignments, type CodeReceipt } from "./code-receipt"

const reserved = /^feature\/workflow_[0-9a-f]{64}$/

/** PR creation and Web delivery require the same accepted run, complete roles, checks and independent review. */
export function acceptedChange(runId: string, run: WorkflowRun, receipt: CodeReceipt) {
  const workers = receipt.subtasks?.length ?? 1
  const reusePlan = receipt.repair?.reusePlan === true
  const planning = reusePlan ? 1 : 2
  if (run.runId !== runId || run.status !== "accepted" || !run.branch || !reserved.test(run.branch) ||
      receipt.attemptId !== runId || !receipt.taskId || receipt.profile !== "opencode-v2" ||
      receipt.status !== "succeeded" || receipt.failure || receipt.revision !== run.baseRevision || receipt.branch !== run.branch ||
      !receipt.diff || !receipt.changedPaths.length || receipt.check !== "passed" || receipt.review !== "accepted" ||
      (receipt.batch ? !receipt.subtasks || !validCodeAssignments(receipt.batch, receipt.subtasks, receipt.changedPaths) : !!receipt.subtasks) ||
      (reusePlan && (!receipt.batch || !receipt.repair?.tree || !run.retryOf || run.retryOf !== receipt.taskId)) ||
      receipt.completedSteps !== workers + planning + 1 || !receipt.models || !receipt.criteria?.length ||
      !completeCodeSessions(receipt.sessions, receipt.subtasks?.length, reusePlan) ||
      receipt.usage?.totalAttempts !== workers + planning + 2 || receipt.phaseUsage?.analysing?.totalAttempts !== planning ||
      receipt.phaseUsage.editing?.totalAttempts !== workers || receipt.phaseUsage.reviewing?.totalAttempts !== 2) {
    return "execution" as const
  }
  const { audit, verification, humanReview } = receipt
  if (verification?.status !== "passed" || verification.failure || !verification.commands.length || !verification.finishedAt ||
      verification.commands.some((check) => check.status !== "passed" || check.exitCode !== 0 || !check.finishedAt) ||
      audit?.status !== "accepted" || audit.failure || !audit.comment?.trim() || !audit.attempted ||
      audit.startedAt < verification.finishedAt ||
      !audit.sessionId || !audit.messageId || !audit.stepId || audit.messageId === audit.stepId ||
      receipt.sessions?.some((session) => session.sessionId === audit.sessionId) ||
      humanReview?.decision !== "accept" || humanReview.decidedAt < audit.startedAt) {
    return "review" as const
  }
  return { branch: run.branch, approved: humanReview.decidedAt, checks: verification.commands.length }
}
