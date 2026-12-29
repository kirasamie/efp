import { Effect, ManagedRuntime, Result } from "effect"
import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { CodeExecutionClient, codeExecutionHttpLayer, type CodeExecution, type HumanReviewInput } from "../model/code-execution-client"
import { reviewView, transitionReview, type ReviewAction, type ReviewState } from "./human-review-machine"
import { budgetFailure, CodeBudget } from "./code-budget"
import "./run-clarification.css"

const auditLabels = {
  running: "Идёт итоговое ревью",
  accepted: "Итоговое ревью пройдено",
  rejected: "Ревьюер запросил доработку",
  failed: "Итоговое ревью не завершено",
}

/** Keeps the model's free-form comment separate from safe, locally worded service failures. */
function auditFailure(code?: string) {
  const reason = budgetFailure(code)
  if (reason) return reason
  switch (code) {
    case "worktree-mismatch": return "Сохранённый diff отличается от рабочей копии."
    case "source-unavailable": return "Отправка данных ревьюеру заблокирована проверкой содержимого."
    case "audit-timeout":
    case "provider-timeout": return "Истекло время ожидания результата ревью."
    case "provider-rate-limit": return "Провайдер ограничил частоту запросов."
    case "provider-unconfigured":
    case "provider-auth": return "Проверь подключение модели ревьюера на сервере Workflow."
    case "interrupted": return "Запрос прерван до сохранения вердикта."
    default: return "Сервер не получил подтверждённый вердикт. Проверь журнал запуска."
  }
}

/** Shows the server's saved patch and submits a decision for this execution. */
export function HumanReviewPanel(props: { runId: string; active: boolean; receipt: CodeExecution; onReceipt: (receipt: CodeExecution) => void }) {
  const runtime = ManagedRuntime.make(codeExecutionHttpLayer)
  const controller = new AbortController()
  const [comment, setComment] = createSignal("")
  const [state, setState] = createSignal<ReviewState>({ type: "ready" })
  const view = createMemo(() => reviewView(state(), props.receipt, props.active))
  // This is a display hint only. The CLI independently checks the running container and both Git trees.
  const compose = () => props.receipt.worktree?.startsWith("/data/worktrees/efp-code-" + props.runId + "-")
  const preview = () => <>
    node script/efp/dev.mjs workflow-pr {props.runId}
    <Show when={compose()}>{" "}<span>--compose</span> &lt;имя-проекта&gt;</Show>
  </>
  let outcome: HTMLParagraphElement | undefined
  onCleanup(() => {
    setState({ type: "disposed" })
    controller.abort()
    void runtime.dispose()
  })

  /** Reconciles uncertain writes using GET, never by repeating an audit or a human decision. */
  async function submit(action: ReviewAction) {
    const before = state()
    const next = transitionReview(before, { type: "request", action }, view())
    if (before === next || next.type !== "busy") return
    setState(next)
    const request = (input: ReviewAction) => runtime.runPromise(
      Effect.flatMap(CodeExecutionClient, (client) =>
        typeof input === "string" ? client[input](props.runId) : client.review(props.runId, input))
        .pipe(Effect.timeout("12 seconds"), Effect.result),
      { signal: controller.signal },
    )
    const saved = await request(action).catch(() => undefined)
    if (state() !== next) return
    const result = action !== "read" && (!saved || Result.isFailure(saved))
      ? await request("read").catch(() => undefined) : saved
    if (state() !== next) return
    if (!result || Result.isFailure(result)) {
      setState(transitionReview(next, { type: "failure" }, view()))
      return
    }
    setState(transitionReview(next, { type: "response", receipt: result.success }, view()))
    props.onReceipt(result.success)
    if (result.success.humanReview && typeof next.intent !== "string") outcome?.focus()
  }

  createEffect(() => {
    if (!view().poll) return
    const timer = setTimeout(() => void submit("read"), 2_000)
    onCleanup(() => clearTimeout(timer))
  })

  /** Sends a nonempty comment for requested changes, or an optional comment for acceptance. */
  function decide(decision: HumanReviewInput["decision"]) {
    const text = comment().trim()
    void submit(text ? { decision, comment: text } : { decision })
  }

  return (
    <section class="clarification-panel" aria-label="Решение по правке" aria-busy={view().busy}>
      <Show when={props.receipt.diff} fallback={<p>Для этого запуска diff недоступен. Ручное решение требует сохранённой правки.</p>}>
        {(diff) => <pre class="workflow-review-diff" tabindex="0" aria-label="Сохранённый Git diff">{diff()}</pre>}
      </Show>
      <Show when={view().showAudit}>
        <Show when={props.receipt.budget}>{(budget) => <CodeBudget budget={budget()} />}</Show>
        <Show when={budgetFailure(props.receipt.failure)}>{(reason) => <p role="alert" class="error-notice">{reason()}</p>}</Show>
        <p>Проверки пройдены. Ревьюер получит проверенный diff и итоги команд. Запуск расходует один запрос к модели.</p>
        <button type="button" class="button" disabled={!view().canAudit} onClick={() => void submit("audit")}>
          Запустить итоговое ревью
        </button>
      </Show>
      <Show when={props.receipt.audit}>
        {(audit) => (
          <>
            <p role="status">{auditLabels[audit().status]}</p>
            <Show when={audit().status === "failed"}><p class="error-notice">{auditFailure(audit().failure)}</p></Show>
            <Show when={props.receipt.retryAllowed === false}>
              <p role="alert">Запрос аудита мог быть оплачен. Сверь списание у провайдера. Новые попытки заблокированы.</p>
            </Show>
            <Show when={audit().comment}>{(value) => <p>{value()}</p>}</Show>
            <Show when={audit().sessionId}>{(id) => <p>Сессия ревьюера <code>{id()}</code></p>}</Show>
            <Show when={audit().messageId}>{(id) => <p>Сообщение <code>{id()}</code></p>}</Show>
            <Show when={audit().stepId}>{(id) => <p>Ответ <code>{id()}</code></p>}</Show>
            <p>Измеренные токены · {audit().knownTokens ?? "нет данных"}</p>
            <Show when={!props.receipt.humanReview && (audit().status === "failed" || audit().status === "rejected")}>
              <p>Укажи замечания в комментарии и верни правку на доработку.</p>
              <Show when={audit().comment && !comment() && view().canReturn}>
                <button type="button" class="button" onClick={() => setComment(audit().comment ?? "")}>Вставить замечание ревьюера</button>
              </Show>
            </Show>
          </>
        )}
      </Show>
      <p class="clarification-status" role="status" tabindex="-1" ref={outcome}>
        <Show when={props.receipt.humanReview}>
          {(review) => review().decision === "accept" ? "Правка принята вручную" : "Правка возвращена на доработку"}
        </Show>
      </p>
      <Show when={props.receipt.humanReview?.comment}>{(value) => <p>{value()}</p>}</Show>
      <Show when={props.receipt.profile === "opencode-v2" && props.receipt.humanReview?.decision === "accept"}>
        <Show when={!compose() || (props.receipt.batch && props.receipt.tree)}
          fallback={<p>Для PR из Compose нужна задача со списком файлов и сохранённым деревом Git.</p>}>
          <Show when={compose()}>
            <p>На хосте укажи путь к клону в <code>EFP_WORKFLOW_PROJECT</code>. Подставь имя проекта Compose из <code>docker compose ls</code>. В контейнере нужен <code>EFP_WORKFLOW_GITHUB_REPO</code>.</p>
          </Show>
          <p>Проверь дерево Git из корня EFP. Команда покажет SHA и целевую ветку без отправки.</p>
          <pre class="workflow-review-diff workflow-review-command" tabindex="0" aria-label="Команда просмотра дерева">{preview()}</pre>
          <p>Для отправки PR в develop подтверди публикацию в терминале. Проверить PR можно в отчёте по номеру и SHA коммита.</p>
          <Show when={props.receipt.batch}>
            <p>После перевода PR в режим ревью проверь его по номеру. Workflow вычислит ожидаемый коммит и сверит CI.</p>
            <pre class="workflow-review-diff workflow-review-command" tabindex="0" aria-label="Команда проверки PR">{preview()} <span>--check</span> &lt;номер-PR&gt;</pre>
          </Show>
        </Show>
      </Show>
      <Show when={props.receipt.diff && !props.receipt.humanReview}>
        <Show when={!view().tested}>
          <p>Принять правку можно после успешных проверок на этапе «Тестирование». Если правка не подходит, верни её с комментарием.</p>
        </Show>
        <label>
          Комментарий к решению
          <textarea value={comment()} onInput={(event) => setComment(event.currentTarget.value)} maxlength={2000} disabled={view().savingDecision} />
        </label>
        <div class="toolbar-actions">
          <button type="button" class="button" disabled={!view().canAccept} onClick={() => decide("accept")}>Принять правку</button>
          <button type="button" class="button" disabled={!view().canReturn || !comment().trim()} onClick={() => decide("request-changes")}>
            Вернуть на доработку
          </button>
        </div>
      </Show>
      <Show when={view().unknown}>
        <p class="error-notice" role="alert">Состояние ревью не подтверждено. Сверь его с сервером.</p>
        <button type="button" class="button" onClick={() => void submit("read")}>
          Сверить состояние
        </button>
      </Show>
      <Show when={view().notice}>{(message) => <p class="error-notice" role="alert">{message()}</p>}</Show>
    </section>
  )
}
