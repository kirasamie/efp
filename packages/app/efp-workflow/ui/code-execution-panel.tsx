import { Effect, ManagedRuntime, Result } from "effect"
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { CodeExecutionClient, codeExecutionHttpLayer, type CodeExecution, type CodeSelection } from "../model/code-execution-client"
import { codeView, transitionCode, type CodeOperation, type CodeState } from "./code-execution-machine"
import { CodeSessions, CodeStart, PinnedModels } from "./code-sessions"
import { codeStatus } from "./live-stages"
import "./run-clarification.css"

/** Explains actionable server failures with user-facing language. */
export function executionFailure(code: string | undefined) {
  switch (code) {
    case "provider-unconfigured":
    case "no-model":
      return "Проверь подключение AI API и доступность выбранных моделей на сервере Workflow."
    case "checkpoint-mismatch":
      return "Сохранённые шаги не соответствуют текущей задаче. Подготовь новую попытку."
    case "invalid-proposal":
      return "Модель вернула правку, которую сервер не смог безопасно применить."
    case "no-changes":
      return "Модель не предложила изменений."
    case "no-source":
      return "В исходном коммите не нашлось подходящих файлов для правки."
    case "source-unavailable":
      return "Workflow не смог прочитать нужные файлы в исходном коммите."
    case "source-too-large":
      return "Объём исходных файлов превышает лимит Workflow для одной правки."
    case "execution-timeout":
      return "Подготовка правки превысила лимит времени."
    case "opencode-unavailable":
      return "Workflow не удалось запустить OpenCode. Проверь настройки сервера и подключение модели."
    case "opencode-incomplete":
      return "OpenCode не вернул полный результат. Проверь сессии и журнал запуска."
    case "interrupted":
      return "Работа прервалась до завершения правки."
    case "review-rejected":
      return "Правка не соответствует заданию."
    case "documentation-not-requested":
      return "Модель на этапе анализа предложила менять только документацию. Для этого задания нужна правка приложения."
    case "diff-check-failed":
      return "AI-ревью приняло правку, но Git обнаружил ошибку в diff."
    case "patch-rejected":
      return "AI-ревью приняло правку, но применить её в Git не удалось."
    case "analysis-unavailable":
      return "Не удалось получить подтверждённый результат анализа задачи."
    case "review-unavailable":
      return "Не удалось получить подтверждённый результат AI-ревью."
    case "workspace-failed":
      return "Не удалось подготовить изолированное рабочее дерево Git."
    default:
      return "Workflow не смог подготовить правку. Проверь журнал запуска."
  }
}

/** Shows coding progress and requests execution only after an explicit user action. */
export function CodeExecutionPanel(props: {
  runId: string
  canStart: boolean
  refresh?: number
  onReceipt?: (receipt: CodeExecution) => void
}) {
  const runtime = ManagedRuntime.make(codeExecutionHttpLayer)
  const controller = new AbortController()
  const [state, setState] = createSignal<CodeState>({ type: "idle" })
  const view = createMemo(() => codeView(state()))
  const receipt = () => view().receipt
  const requestError = createMemo(() => {
    const failure = view().failed
    if (!failure) return
    if (failure.method === "stop") return "Остановка правки не подтверждена. Обнови состояние перед повторной командой."
    if (failure.code === "provider-unconfigured") return executionFailure(failure.code)
    if (failure.method === "start" && failure.code === "invalid-input") return "Проверь задание и обнови список моделей."
    if (failure.method === "pause" || failure.method === "resume")
      return "Сервер не подтвердил смену состояния. Обнови состояние перед повторной командой."
    const code = failure.code
    if (!code || code === "invalid-response" || code === "network-unavailable" || code === "service-unavailable")
      return "Не удалось получить состояние. Обнови его перед повторным запуском."
    return executionFailure(code)
  })
  let poll: ReturnType<typeof setTimeout> | undefined

  onCleanup(() => {
    setState((current) => transitionCode(current, { type: "dispose" }))
    controller.abort()
    clearTimeout(poll)
    void runtime.dispose()
  })

  /** Serializes control commands and polling, reconciling queued refreshes only with reads. */
  async function load(method: CodeOperation, models?: CodeSelection) {
    if ((method === "start" || method === "resume" || method === "suggest") && !props.canStart) return
    const before = state()
    const next = transitionCode(before, { type: "request", method })
    if (next === before || next.type !== "loading") return
    setState(next)
    if (before.type === "loading") return
    clearTimeout(poll)
    const request = next.request
    const program = Effect.flatMap(CodeExecutionClient, (client) =>
      method === "start" ? client.start(props.runId, models) : client[method](props.runId))
      .pipe(Effect.timeout("30 seconds"), Effect.result)
    const result = await runtime.runPromise(program, { signal: controller.signal }).catch(() => undefined)
    const current = state()
    if (current.type !== "loading" || current.request !== request) return
    const settled = transitionCode(current, result && Result.isSuccess(result)
      ? { type: "response", request, receipt: result.success }
      : { type: "failure", request, code: result && "code" in result.failure ? result.failure.code : undefined })
    setState(settled)
    if (settled.type === "ready") props.onReceipt?.(settled.receipt)
    if (state() !== settled) return
    if (current.refresh === "queued") return void load("read")
    if (view().poll) poll = setTimeout(() => void load("read"), receipt()?.status === "paused" ? 6_000 : 2_000)
  }

  createEffect(on(() => props.refresh, () => void load("read")))

  return (
    <Show when={receipt()?.failure !== "unsupported-task" && (props.canStart || receipt()?.status !== "pending")}>
      <section class="clarification-panel" aria-label="Исполнение задачи" aria-busy={view().pending}>
        <h3>Исполнение задачи</h3>
        <p role="status">
          <Show when={receipt()} fallback={requestError() ? "Состояние неизвестно" : "Загрузка состояния…"}>
            {(current) => codeStatus(current(), view().operation)}
          </Show>
        </p>
        <Show when={receipt()?.completedSteps !== undefined}>
          <p>Выполнено шагов модели {receipt()?.completedSteps} из 4</p>
        </Show>
        <Show when={receipt()?.models}>{(models) => <PinnedModels models={models()} />}</Show>
        <Show when={receipt()?.effort}>{(value) => <p>Профиль Auto · {value()}</p>}</Show>
        <Show when={requestError()}>
          <p class="error-notice" role="alert">{requestError()}</p>
          <button type="button" class="button" disabled={view().pending} onClick={() => void load("read")}>Обновить состояние</button>
        </Show>
        <Show when={props.canStart && view().showStart}>
          <p>Workflow передаст задание и подобранные файлы в настроенный AI API. Запрос может расходовать квоту API. Правка сохранится в отдельном рабочем дереве Git.</p>
          <CodeStart disabled={view().pending} models={receipt()?.manualModels} effortAvailable={receipt()?.effortAvailable}
            recovery={receipt()?.recovery} suggest={() => void load("suggest")}
            start={(models) => void load("start", models)} />
        </Show>
        <Show when={view().showStop}>
          <div class="toolbar-actions">
            <Show when={view().showPause}>
              <button type="button" class="button" disabled={view().pending} onClick={() => void load("pause")}>На паузу</button>
            </Show>
            <Show when={view().showResume}>
              <button type="button" class="button" disabled={view().pending || !props.canStart} onClick={() => void load("resume")}>Продолжить правку</button>
            </Show>
            <button type="button" class="button" disabled={view().pending} onClick={() => void load("stop")}>Остановить правку</button>
          </div>
        </Show>
        <Show when={receipt()?.status === "paused" && receipt()?.failure}>
          <p class="error-notice" role="alert">Продолжить пока не удалось. Завершённые шаги сохранены. {executionFailure(receipt()?.failure)}</p>
        </Show>
        <Show when={receipt()?.status === "failed" && receipt()?.failure !== "interrupted"}>
          <p class="error-notice" role="alert">{executionFailure(receipt()?.failure)}</p>
        </Show>
        <Show when={receipt()?.sessions?.length ? receipt() : undefined}>
          {(current) => <CodeSessions receipt={current()} />}
        </Show>
        <Show when={receipt()?.status === "succeeded" && receipt()} keyed>
          {(execution) => (
            <>
              <Show when={execution.branch}><p>Ветка правки <code>{execution.branch}</code></p></Show>
              <Show when={execution.worktree}><p>Рабочее дерево <code>{execution.worktree}</code></p></Show>
              <Show when={execution.revision}><p>Коммит <code>{execution.revision}</code></p></Show>
              <Show when={!execution.models && execution.modelId}><p>Модель <code>{execution.modelId}</code></p></Show>
              <Show when={execution.check === "passed"}><p>Проверка формата Git diff пройдена.</p></Show>
              <Show when={execution.review === "accepted"}>
                <p>{execution.profile === "opencode-v2" ? "Предварительное ревью пройдено. Итоговое ревью доступно после проверок на этапе «Ревью кода»." :
                  "AI-ревью подтвердило соответствие задаче. Тесты приложения учитываются отдельно."}</p>
              </Show>
              <Show when={execution.changedPaths.length > 0}>
                <h4>Изменённые файлы</h4>
                <ul><For each={execution.changedPaths}>{(path) => <li><code>{path}</code></li>}</For></ul>
              </Show>
            </>
          )}
        </Show>
      </section>
    </Show>
  )
}
