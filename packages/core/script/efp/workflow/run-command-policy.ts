import type {
  WorkflowRun,
  WorkflowRunClarification,
  WorkflowRunCommand,
  WorkflowRunEvent,
} from "@opencode/schema/efp-workflow"
import { createHash } from "node:crypto"
import { previewWorkflowRouting } from "./routing-policy"

/** Maps each operator action to its public journal event without payload data. */
export const runCommandEvents = {
  stop: "run.stopped",
  resume: "run.resumed",
  "ask-clarification": "run.clarification.requested",
  "answer-clarification": "run.clarification.answered",
} as const satisfies Record<WorkflowRunCommand["command"], WorkflowRunEvent["type"]>

/** The server-owned question for the initial local clarification policy. */
export const taskAmbiguousQuestion = "Какой результат нужен и по какому признаку считать задачу выполненной?"

/** Identifies the single local ask eligibility rule without reading a model profile. */
export function canRequestClarification(run: WorkflowRun, checkpoint: WorkflowRunClarification["checkpoint"]) {
  if (run.status !== "accepted" || checkpoint !== null) return false

  const decision = previewWorkflowRouting({ task: run.task, selection: { mode: "auto", effort: "standard" } })
  return decision.kind === "needs-input" && decision.reason === "task-ambiguous"
}

/** Chooses an allowed transition while preserving an open checkpoint across a stop and resume. */
export function nextRunStatus(
  run: WorkflowRun,
  checkpoint: WorkflowRunClarification["checkpoint"],
  command: WorkflowRunCommand,
): WorkflowRun["status"] | undefined {
  switch (command.command) {
    case "stop":
      if (run.status === "accepted" || run.status === "awaiting-input") return "stopped"
      return
    case "resume":
      if (run.status === "stopped") return checkpoint?.answer === null ? "awaiting-input" : "accepted"
      return
    case "ask-clarification":
      if (canRequestClarification(run, checkpoint)) return "awaiting-input"
      return
    case "answer-clarification":
      if (
        run.status === "awaiting-input" &&
        checkpoint?.answer === null &&
        checkpoint.checkpointId === command.checkpointId
      ) {
        return "accepted"
      }
      return
  }
}

/** Canonicalizes a decoded command so equivalent retries match without storing another copy of the answer. */
export function runCommandFingerprint(input: WorkflowRunCommand) {
  const parts: (string | number)[] = [input.command, input.expectedSequence]
  if (input.command === "answer-clarification") parts.push(input.checkpointId, input.answer)
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

/** Recovers the only possible outcomes for events written before explicit command receipts. */
export function legacyRunCommandStatus(event: WorkflowRunEvent): WorkflowRun["status"] | undefined {
  if (event.type === "run.stopped") return "stopped"
  if (event.type === "run.resumed") return "accepted"
}
