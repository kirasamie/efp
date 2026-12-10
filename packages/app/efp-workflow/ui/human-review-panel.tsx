import { Effect, ManagedRuntime, Result } from "effect"
import { Show, createSignal, onCleanup } from "solid-js"
import { CodeExecutionClient, codeExecutionHttpLayer, type CodeExecution, type HumanReviewInput } from "../model/code-execution-client"
import "./run-clarification.css"

/** Shows the server's saved patch and submits a decision for this execution. */
export function HumanReviewPanel(props: { runId: string; receipt: CodeExecution; onReceipt: (receipt: CodeExecution) => void }) {
  const runtime = ManagedRuntime.make(codeExecutionHttpLayer)
  const controller = new AbortController()
  const [comment, setComment] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [unconfirmed, setUnconfirmed] = createSignal<HumanReviewInput>()
  let outcome: HTMLParagraphElement | undefined
  onCleanup(() => {
    controller.abort()
    void runtime.dispose()
  })

  /** Persists the requested decision or reconciles an earlier uncertain submission. */
  async function submit(input: HumanReviewInput, reconcileOnly = false) {
    if (busy() || props.receipt.humanReview || !props.receipt.diff) return
    setBusy(true)
    setError(undefined)
    const request = (read: boolean) => runtime.runPromise(
      Effect.flatMap(CodeExecutionClient, (client) => read ? client.read(props.runId) : client.review(props.runId, input))
        .pipe(Effect.timeout("12 seconds"), Effect.result),
      { signal: controller.signal },
    )
    try {
      const saved = reconcileOnly ? undefined : await request(false)
      const resolved = saved && Result.isSuccess(saved) ? saved : await request(true)
      if (controller.signal.aborted) return
      if (Result.isFailure(resolved)) {
        setUnconfirmed(input)
        setError("Сверь состояние запуска, чтобы узнать, сохранилось ли решение.")
        return
      }

      const next = resolved.success
      setUnconfirmed(undefined)
      props.onReceipt(next)
      if (!next.humanReview) setError("Сервер пока не подтвердил решение. Проверь состояние и повтори отправку при необходимости.")
      else if (next.humanReview.decision !== input.decision || next.humanReview.comment !== input.comment)
        setError("Для этой правки уже сохранено другое решение. Ниже показан вердикт сервера.")
      if (next.humanReview) outcome?.focus()
    } catch {
      if (!controller.signal.aborted) {
        setUnconfirmed(input)
        setError("Не удалось подтвердить решение. Сверь состояние запуска перед повтором.")
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  /** Sends a nonempty comment for requested changes, or an optional comment for acceptance. */
  function decide(decision: HumanReviewInput["decision"]) {
    const text = comment().trim()
    if (unconfirmed() || (decision === "request-changes" && !text)) return
    void submit(text ? { decision, comment: text } : { decision })
  }

  return (
    <section class="clarification-panel" aria-label="Решение по правке" aria-busy={busy()}>
      <Show when={props.receipt.diff} fallback={<p>Для этого запуска diff недоступен. Ручное решение требует сохранённой правки.</p>}>
        {(diff) => <pre class="workflow-review-diff" tabindex="0" aria-label="Сохранённый Git diff">{diff()}</pre>}
      </Show>
      <p class="clarification-status" role="status" tabindex="-1" ref={outcome}>
        <Show when={props.receipt.humanReview}>
          {(review) => review().decision === "accept" ? "Правка принята вручную" : "Правка возвращена на доработку"}
        </Show>
      </p>
      <Show when={props.receipt.humanReview?.comment}>{(value) => <p>{value()}</p>}</Show>
      <Show when={props.receipt.diff && !props.receipt.humanReview}>
        <label>
          Комментарий к решению
          <textarea value={comment()} onInput={(event) => setComment(event.currentTarget.value)} maxlength={2000} disabled={busy()} />
        </label>
        <div class="toolbar-actions">
          <button type="button" class="button" disabled={busy() || !!unconfirmed()} onClick={() => decide("accept")}>Принять правку</button>
          <button type="button" class="button" disabled={busy() || !!unconfirmed() || !comment().trim()} onClick={() => decide("request-changes")}>
            Вернуть на доработку
          </button>
        </div>
      </Show>
      <Show when={unconfirmed()}>
        {(input) => <button type="button" class="button" disabled={busy()} onClick={() => void submit(input(), true)}>
          Сверить состояние
        </button>}
      </Show>
      <Show when={error()}>{(message) => <p class="error-notice" role="alert">{message()}</p>}</Show>
    </section>
  )
}
