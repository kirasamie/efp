import { Effect, ManagedRuntime, Result } from "effect"
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js"
import { CodeExecutionClient, codeExecutionHttpLayer, type CodeExecution } from "../model/code-execution-client"

const states = { pending: "Ожидает запуска", running: "В работе", passed: "Пройдена", failed: "Ошибка" }

/** Explains a verification failure without displaying an internal path or raw exception. */
function failureLabel(code: string | undefined) {
  if (code === "worktree-mismatch") return "Файлы отличаются от сохранённой правки. Создай новый запуск с актуальным заданием."
  if (code === "test-timeout") return "Проверка превысила лимит времени."
  if (code === "interrupted") return "Проверка прервалась. Её успех не подтверждён."
  if (code === "test-unavailable") return "Команда проверки недоступна на сервере."
  return "Проверка завершилась с ошибкой. Посмотри результат команды."
}

/** Starts configured checks and keeps observing the same durable attempt across stage selection. */
export function VerificationPanel(props: { runId: string; receipt: CodeExecution; canStart: boolean; onReceipt: (receipt: CodeExecution) => void }) {
  const runtime = ManagedRuntime.make(codeExecutionHttpLayer)
  const controller = new AbortController()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [unconfirmed, setUnconfirmed] = createSignal(false)
  let poll: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    clearTimeout(poll)
    controller.abort()
    void runtime.dispose()
  })

  /** Reconciles an uncertain start with a read and never repeats a process launch automatically. */
  async function load(start: boolean) {
    if (busy() || controller.signal.aborted) return
    clearTimeout(poll)
    setBusy(true)
    setError(undefined)
    try {
      const request = Effect.flatMap(CodeExecutionClient, (client) => start ? client.test(props.runId) : client.read(props.runId))
        .pipe(Effect.timeout("12 seconds"), Effect.result)
      const result = await runtime.runPromise(request, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (Result.isFailure(result)) {
        if (start) setUnconfirmed(true)
        setError("Не удалось подтвердить состояние проверки. Обнови его перед следующей отправкой.")
        return
      }
      setUnconfirmed(false)
      props.onReceipt(result.success)
    } catch {
      if (!controller.signal.aborted) {
        if (start) setUnconfirmed(true)
        setError("Не удалось прочитать результат проверки. Обнови состояние.")
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  createEffect(() => {
    const status = props.receipt.verification?.status
    const pending = busy()
    const failed = error()
    clearTimeout(poll)
    if (status === "running" && !pending && !failed) poll = setTimeout(() => void load(false), 2_000)
  })

  return (
    <section class="clarification-panel" aria-label="Проверки правки" aria-busy={busy()}>
      <Show when={props.receipt.verification} fallback={
        <Show when={!props.receipt.humanReview} fallback={<p>Решение по правке уже сохранено. Проверки в этой попытке не запускались.</p>}>
          <Show when={props.receipt.verificationConfigured}
            fallback={<p>Для проекта ещё не настроены команды проверок на сервере Workflow.</p>}>
            <p>Проверки выполнятся в рабочем дереве подготовленной правки.</p>
            <Show when={!props.canStart}><p>Продолжи запуск и закрой уточнения перед проверками.</p></Show>
            <button type="button" class="button" disabled={!props.canStart || busy() || unconfirmed()} onClick={() => void load(true)}>Запустить проверки</button>
          </Show>
        </Show>
      }>
        {(verification) => <>
          <p role="status">{states[verification().status]}</p>
          <Show when={verification().failure}>{(failure) => <p class="error-notice">{failureLabel(failure())}</p>}</Show>
          <For each={verification().commands}>{(command) => (
            <div>
              <strong>{command.label} · {states[command.status]}</strong>
              <Show when={command.exitCode !== undefined}><p>Код завершения {command.exitCode}</p></Show>
              <Show when={command.output}>{(output) => <pre class="workflow-review-diff" tabindex="0">{output()}</pre>}</Show>
            </div>
          )}</For>
        </>}
      </Show>
      <Show when={error()}>{(message) => <>
        <p class="error-notice" role="alert">{message()}</p>
        <button type="button" class="button" disabled={busy()} onClick={() => void load(false)}>Обновить состояние проверки</button>
      </>}</Show>
    </section>
  )
}
