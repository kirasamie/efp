import type { WorkflowRun, WorkflowRunClarification } from "@opencode/schema/efp-workflow"
import { uuid } from "@opencode/util/uuid"
import { Effect, ManagedRuntime, Result } from "effect"
import { Show, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup, onMount } from "solid-js"
import {
  GitStartError,
  gitStartHttpLayer,
  readGitClarification,
  sendGitRunCommand,
  type GitStartClient,
} from "../model/git-start-client"
import { WorkflowLink } from "./navigation"
import { eventsHref } from "./route"
import {
  clarificationView,
  transitionClarification,
  type ClarificationEvent,
  type ClarificationState,
} from "./run-clarification-machine"
import { isCommandOutcomeUnknown } from "./run-events-controller"
import "./run-clarification.css"

const requestTimeout = "12 seconds"

/** Shows the current clarification and resumes the same run with a local answer. */
export function RunClarification(props: {
  runId: string
  snapshot?: WorkflowRunClarification
  onStatus?: (status: WorkflowRun["status"]) => void
  onSnapshot?: (snapshot: WorkflowRunClarification) => void
}) {
  const id = createUniqueId()
  const runtime = ManagedRuntime.make(gitStartHttpLayer)
  const lifetime = new AbortController()
  const [state, setState] = createSignal<ClarificationState>(
    props.snapshot ? { type: "ready", snapshot: props.snapshot } : { type: "idle" },
  )
  const [draft, setDraft] = createSignal("")
  const view = createMemo(() => clarificationView(state()))

  /** Bounds a request and distinguishes uncertain writes from rejected commands. */
  async function perform<A>(program: Effect.Effect<A, GitStartError, GitStartClient>) {
    const bounded = program.pipe(
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => Effect.fail(new GitStartError({ code: "service-unavailable" })),
      }),
    )
    try {
      return await runtime.runPromise(Effect.result(bounded), { signal: lifetime.signal })
    } catch {
      return Result.fail(new GitStartError({ code: "service-unavailable" }))
    }
  }

  /** Drives one request claimed by the state machine and discards completions after disposal. */
  function dispatch(event: ClarificationEvent) {
    const before = state()
    const next = transitionClarification(before, event)
    if (next === before) return

    setState(next)
    if (next.type === "reading" || next.type === "sending") void execute(next)
  }

  /** Runs the active request and feeds its result back into the state machine. */
  async function execute(next: Extract<ClarificationState, { type: "reading" | "sending" }>) {
    if (next.type === "reading") {
      const result = await perform(readGitClarification(props.runId))
      if (lifetime.signal.aborted) return
      if (Result.isSuccess(result)) {
        const latest = props.snapshot
        const snapshot = latest && latest.asOfSequence > result.success.asOfSequence ? latest : result.success
        dispatch({ type: "read-succeeded", id: next.id, snapshot })
        props.onStatus?.(snapshot.status)
        props.onSnapshot?.(snapshot)
        return
      }

      dispatch({ type: "failed", id: next.id, uncertain: false, message: "Не удалось загрузить уточнение." })
      return
    }

    const result = await perform(sendGitRunCommand(props.runId, next.input))
    if (lifetime.signal.aborted) return
    if (Result.isSuccess(result)) {
      if (next.input.command === "answer-clarification") setDraft("")
      dispatch({ type: "write-succeeded", id: next.id, nextId: uuid() })
      return
    }

    const uncertain = isCommandOutcomeUnknown(result.failure.code)
    dispatch({
      type: "failed",
      id: next.id,
      uncertain,
      message: uncertain
        ? "Результат отправки неизвестен. Можно повторить тот же запрос."
        : "Изменение не принято. Обнови уточнение перед следующей отправкой.",
    })
  }

  onMount(() => dispatch({ type: "read", id: uuid() }))
  createEffect(on(() => props.snapshot, (snapshot) => {
    if (snapshot) dispatch({ type: "snapshot-observed", snapshot })
  }, { defer: true }))
  onCleanup(() => {
    dispatch({ type: "dispose" })
    lifetime.abort()
    void runtime.dispose()
  })

  return (
    <section class="clarification-panel" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>Уточнение задачи</h2>
      <p class="clarification-status" role="status">
        {view().notice}
      </p>
      <Show when={view().error}>
        <p role="alert">{view().error}</p>
      </Show>
      <Show when={view().retryLabel}>
        {(label) => (
          <button type="button" class="button" onClick={() => dispatch({ type: "retry", id: uuid() })}>
            {label()}
          </button>
        )}
      </Show>
      <Show when={view().showAsk}>
        <button
          type="button"
          class="button"
          disabled={!view().enabled}
          onClick={() => dispatch({ type: "ask", id: uuid() })}
        >
          Запросить уточнение
        </button>
      </Show>
      <Show when={view().checkpoint}>
        {(checkpoint) => (
          <>
            <p class="clarification-question">{checkpoint().question}</p>
            <Show when={checkpoint().answer}>
              {(answer) => (
                <dl>
                  <dt>Сохранённый ответ</dt>
                  <dd>{answer().text}</dd>
                </dl>
              )}
            </Show>
          </>
        )}
      </Show>
      <Show when={view().showAnswer}>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            dispatch({ type: "answer", id: uuid(), text: draft() })
          }}
        >
          <label>
            Ответ на уточнение
            <textarea
              maxlength={2000}
              required
              disabled={!view().enabled}
              value={draft()}
              onInput={(event) => setDraft(event.currentTarget.value)}
            />
          </label>
          <button type="submit" class="button" disabled={!view().enabled || !draft().trim()}>
            Продолжить с ответом
          </button>
        </form>
      </Show>
      <Show when={view().showResume}>
        <p>Уточнение сохранено. Возобнови запуск в журнале, чтобы ответить.</p>
        <WorkflowLink class="button" href={eventsHref(props.runId)}>
          Перейти к возобновлению
        </WorkflowLink>
      </Show>
      <Show when={view().showEmpty}>
        <p>Открытых уточнений нет.</p>
      </Show>
    </section>
  )
}
