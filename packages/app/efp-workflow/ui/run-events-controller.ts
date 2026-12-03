import type {
  WorkflowRun,
  WorkflowRunCommand,
  WorkflowRunCommandResult,
  WorkflowRunEventPage,
} from "@opencode/schema/efp-workflow"
import { uuid } from "@opencode/util/uuid"
import { Effect, ManagedRuntime, Result } from "effect"
import { batch, createEffect, createSignal, onCleanup } from "solid-js"
import { GitStartError, gitStartHttpLayer, readGitJournal, sendGitRunCommand } from "../model/git-start-client"

const pageSize = 20
type RunControlCommand = Extract<WorkflowRunCommand, { command: "stop" | "resume" }>
const pendingCommands = new Map<string, RunControlCommand>()

type Snapshot = { readonly run: WorkflowRun; readonly events: WorkflowRunEventPage }
type JournalState =
  | { readonly tag: "loading" }
  | { readonly tag: "loaded"; readonly snapshot: Snapshot }
  | { readonly tag: "failed"; readonly error: GitStartError }

/** Preserves a command's retry key when the server outcome could be unknown. */
export function isCommandOutcomeUnknown(code: GitStartError["code"]) {
  return code === "network-unavailable" || code === "invalid-response" || code === "service-unavailable"
}

/** Loads and controls a workflow run for the lifetime of its journal view. */
export function createRunEventsController(runId: string) {
  const runtime = ManagedRuntime.make(gitStartHttpLayer)
  const lifetime = new AbortController()
  const [positions, setPositions] = createSignal<readonly (number | undefined)[]>([undefined])
  const [reload, setReload] = createSignal(0)
  const [state, setState] = createSignal<JournalState>({ tag: "loading" })
  const [selectedSequence, setSelectedSequence] = createSignal<number>()
  const [receipt, setReceipt] = createSignal<WorkflowRunCommandResult>()
  const [pending, setPending] = createSignal(pendingCommands.get(runId))
  const [commandBusy, setCommandBusy] = createSignal(false)
  const [commandError, setCommandError] = createSignal<GitStartError>()
  const [requiresRefresh, setRequiresRefresh] = createSignal(false)

  const snapshot = () => {
    const current = state()

    return current.tag === "loaded" ? current.snapshot : undefined
  }
  const error = () => {
    const current = state()

    return current.tag === "failed" ? current.error : undefined
  }
  const latest = () => {
    const events = snapshot()?.events

    return events?.nextAfter === null ? events.items.at(-1) : undefined
  }
  const selected = () => {
    const sequence = selectedSequence()
    const recorded = receipt()?.event
    const items = snapshot()?.events.items

    return (
      items?.find((event) => event.sequence === sequence) ??
      (recorded && recorded.sequence === sequence ? recorded : items?.at(-1))
    )
  }
  const action = () => {
    const retry = pending()
    const run = snapshot()?.run

    if (retry) return retry.command
    if (!run || !latest()) return

    return run.status === "stopped" ? "resume" : "stop"
  }

  onCleanup(() => {
    lifetime.abort()
    void runtime.dispose()
  })

  createEffect(() => {
    reload()
    const controller = new AbortController()
    const program = readGitJournal(runId, { limit: pageSize, after: positions().at(-1) })
    onCleanup(() => controller.abort())
    setState({ tag: "loading" })

    void runtime.runPromise(Effect.result(program), { signal: controller.signal }).then(
      (result) => {
        if (controller.signal.aborted) return

        if (Result.isFailure(result)) {
          setState({ tag: "failed", error: result.failure })
          return
        }

        batch(() => {
          setState({ tag: "loaded", snapshot: result.success })
          setRequiresRefresh(false)
        })
      },
      () => {
        if (!controller.signal.aborted) {
          setState({ tag: "failed", error: new GitStartError({ code: "service-unavailable" }) })
        }
      },
    )
  })

  /** Moves between server pages and selects the last event on the destination page. */
  function movePage(position?: number) {
    batch(() => {
      setSelectedSequence(undefined)
      setCommandError(undefined)
      setPositions((stack) =>
        position === undefined ? stack.slice(0, Math.max(1, stack.length - 1)) : [...stack, position],
      )
    })
  }

  /** Applies a confirmed action or retries the exact request whose outcome is unknown. */
  async function submitCommand() {
    const before = snapshot()
    const command = action()
    const last = latest()
    const retry = pending()

    if (!before || !command || commandBusy() || requiresRefresh() || (!retry && !last)) return

    const input = retry ?? (last && { command, requestId: uuid(), expectedSequence: last.sequence })
    if (!input) return

    pendingCommands.set(runId, input)
    batch(() => {
      setPending(input)
      setCommandError(undefined)
      setCommandBusy(true)
    })

    try {
      const result = await runtime.runPromise(Effect.result(sendGitRunCommand(runId, input)), {
        signal: lifetime.signal,
      })
      if (lifetime.signal.aborted) return

      if (Result.isFailure(result)) {
        if (!isCommandOutcomeUnknown(result.failure.code)) {
          pendingCommands.delete(runId)
          setPending(undefined)
          setRequiresRefresh(true)
        }
        setCommandError(result.failure)
        return
      }

      const { event } = result.success
      pendingCommands.delete(runId)
      batch(() => {
        setPending(undefined)
        setReceipt(result.success)
        setSelectedSequence(event.sequence)
        if (last && before.events.items.length === pageSize && event.sequence > last.sequence) {
          setPositions((stack) => [...stack, last.sequence])
        }
        setReload((count) => count + 1)
      })
    } catch {
      if (!lifetime.signal.aborted) setCommandError(new GitStartError({ code: "service-unavailable" }))
    } finally {
      if (!lifetime.signal.aborted) setCommandBusy(false)
    }
  }

  const pageNumber = () => positions().length

  /** Rereads the active page and the current run status. */
  function refresh() {
    setCommandError(undefined)
    setReload((count) => count + 1)
  }

  /** Navigates to the next page using its server-issued cursor. */
  function nextPage() {
    const next = snapshot()?.events.nextAfter
    if (next != null) movePage(next)
  }

  return {
    state,
    snapshot,
    error,
    selected,
    selectSequence: setSelectedSequence,
    receipt,
    pending,
    commandBusy,
    commandError,
    requiresRefresh,
    action,
    pageNumber,
    refresh,
    previousPage: () => movePage(),
    nextPage,
    submitCommand,
  }
}
