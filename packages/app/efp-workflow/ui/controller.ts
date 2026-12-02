import type { ManagedRuntime } from "effect"
import { createEffect, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { Command, Run, Scenario } from "../model/contract"
import { sendCommand, startRun } from "../model/programs"
import type { Workflow } from "../model/service"
import { steps } from "../model/stages"

/** Connects workflow programs to the selected stage, command state, and autoplay timer. */
export function createWorkflowController(
  runtime: ManagedRuntime.ManagedRuntime<Workflow, never>,
  initial: Run,
  runs: readonly Run[],
  onStart: (runId: string) => void,
) {
  const [state, setState] = createStore({
    run: initial,
    runs,
    selected: Math.min(initial.cursor, steps.length - 1),
    playing: false,
    busy: false,
    failed: false,
  })

  /** Serializes UI commands and submits the last observed run identity and sequence. */
  async function send(command: Command) {
    if (state.busy) return
    setState({ busy: true, failed: false })

    try {
      const run = await runtime.runPromise(
        sendCommand({
          taskId: state.run.taskId,
          runId: state.run.runId,
          expectedSequence: state.run.events.length,
          command,
        }),
      )

      setState("runs", (runs) => runs.map((item) => (item.runId === run.runId ? run : item)))

      if (state.run.runId !== run.runId) return

      const follow =
        state.playing || state.selected === state.run.cursor || command !== "advance" || run.phase !== "ready"

      setState({
        run,
        selected: follow ? Math.min(run.cursor, steps.length - 1) : state.selected,
        playing: state.playing && run.phase === "ready",
      })
    } catch {
      setState({ playing: false, failed: true })
    } finally {
      setState("busy", false)
    }
  }

  /** Creates a new run with its own link and keeps the earlier run in the catalog. */
  async function start(scenario: Scenario) {
    if (state.busy) return
    setState({ playing: false, busy: true, failed: false })

    try {
      const run = await runtime.runPromise(startRun(scenario))
      setState({ run, runs: [run, ...state.runs], selected: 0 })
      onStart(run.runId)
    } catch {
      setState("failed", true)
    } finally {
      setState("busy", false)
    }
  }

  createEffect(() => {
    if (!state.playing) return
    const timer = window.setInterval(() => send("advance"), 650)
    onCleanup(() => window.clearInterval(timer))
  })

  /** Opens an existing run without changing its workflow state. */
  function open(runId: string) {
    if (runId === state.run.runId) return
    const run = state.runs.find((item) => item.runId === runId)

    if (run) setState({ run, selected: Math.min(run.cursor, steps.length - 1), playing: false, failed: false })
  }

  return {
    state,
    open,
    send,
    select: (selected: number) => setState({ selected }),
    toggle: () => setState("playing", (playing) => !playing),
    start,
  }
}
