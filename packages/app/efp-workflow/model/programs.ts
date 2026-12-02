import { Effect } from "effect"
import type { Scenario, WorkflowCommand } from "./contract"
import { Workflow } from "./service"

/** Loads the available runs across all their current statuses. */
export const listRuns = Effect.fn("WorkflowPreview.list")(function* () {
  const workflow = yield* Workflow

  return yield* workflow.list()
})

/** Starts the selected scenario at its first stage. */
export const startRun = Effect.fn("WorkflowPreview.start")(function* (scenario: Scenario) {
  const workflow = yield* Workflow

  return yield* workflow.start(scenario)
})

/** Submits a command and returns the service's updated run snapshot. */
export const sendCommand = Effect.fn("WorkflowPreview.send")(function* (command: WorkflowCommand) {
  const workflow = yield* Workflow

  return yield* workflow.send(command)
})
