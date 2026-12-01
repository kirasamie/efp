import { Schema } from "effect"

export type Scenario = typeof Scenario.Type

/** Allowed scenario identifiers at the browser input boundary. */
const Scenario = Schema.Literals(["success", "clarify", "timeout", "regression", "stale"])

/** Parses a scenario selection and throws on an unsupported identifier. */
export const decodeScenario = Schema.decodeUnknownSync(Scenario)

/** Journal entry for one step attempt, with nullable revision, evidence, and token usage. */
const Event = Schema.Struct({
  task_id: Schema.String,
  run_id: Schema.String,
  sequence: Schema.Number,
  stage: Schema.String,
  attempt_id: Schema.String,
  type: Schema.Literals([
    "stage.passed",
    "stage.failed",
    "stage.timeout",
    "decision.requested",
    "decision.recorded",
    "run.stopped",
    "run.resumed",
  ]),
  message: Schema.String,
  revision: Schema.NullOr(Schema.String),
  evidence: Schema.NullOr(Schema.String),
  tokens: Schema.NullOr(Schema.Number),
})

/** Validates a journal entry before it is appended to the run. */
export const decodeEvent = Schema.decodeUnknownSync(Event)

export type WorkflowEvent = typeof Event.Type

export type Status = "pending" | "active" | "passed" | "waiting" | "retrying" | "failed" | "blocked" | "stopped"

/** Run snapshot with a zero-based cursor that can point past the final stage. */
export const RunSnapshot = Schema.Struct({
  taskId: Schema.String,
  runId: Schema.String,
  scenario: Scenario,
  cursor: Schema.Int,
  phase: Schema.Literals(["ready", "waiting", "blocked", "stopped", "done"]),
  attempt: Schema.Int,
  revision: Schema.NullOr(Schema.String),
  events: Schema.Array(Event),
})

export type Run = typeof RunSnapshot.Type

export type Command = "advance" | "approve" | "stop" | "resume"

/** Targets a specific run at the caller's last observed event sequence. */
export type WorkflowCommand = {
  taskId: string
  runId: string
  expectedSequence: number
  command: Command
}

/** A service failure that the workflow controller can present to the caller. */
export class WorkflowError extends Schema.TaggedError<WorkflowError>()("WorkflowError", { message: Schema.String }) {}
