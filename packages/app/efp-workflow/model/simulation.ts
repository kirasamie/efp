import { Effect, Layer } from "effect"
import { uuid } from "@opencode/util/uuid"
import { WorkflowError, type Run } from "./contract"
import { loadPreviewRuns, savePreviewRuns } from "./preview-store"
import { Workflow } from "./service"
import { newRun, transition } from "./transitions"

/** Provides a demo catalog and rejects commands with an outdated run identity or sequence. */
export const simulation = Layer.sync(Workflow, () => {
  let runs = loadPreviewRuns()

  function save(run: Run) {
    const exists = runs.some((item) => item.runId === run.runId)
    runs = exists ? runs.map((item) => (item.runId === run.runId ? run : item)) : [run, ...runs]
    savePreviewRuns(runs)

    return run
  }

  return Workflow.of({
    list: () => Effect.sync(() => runs),
    start: (scenario) => Effect.sync(() => save(newRun(uuid(), scenario))),
    send: Effect.fn("WorkflowSimulation.send")(function* (command) {
      const current = runs.find((run) => run.runId === command.runId)

      if (!current || current.taskId !== command.taskId || current.events.length !== command.expectedSequence) {
        return yield* new WorkflowError({ message: "Запуск изменился. Открой его снова." })
      }

      return save(transition(current, command.command))
    }),
  })
})
