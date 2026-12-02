import { Context, Effect } from "effect"
import type { Run, Scenario, WorkflowCommand, WorkflowError } from "./contract"

/** Service boundary for scenario startup and commands from the workflow controller. */
export class Workflow extends Context.Service<
  Workflow,
  {
    /** Lists the runs available for the current preview. */
    readonly list: () => Effect.Effect<readonly Run[]>

    /** Creates a new run at the first stage of the selected scenario. */
    readonly start: (scenario: Scenario) => Effect.Effect<Run, WorkflowError>

    /** Applies a command against the supplied run ID and expected event sequence. */
    readonly send: (command: WorkflowCommand) => Effect.Effect<Run, WorkflowError>
  }
>()("EFP/WorkflowPreview") {}
