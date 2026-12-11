import { Effect, ManagedRuntime, Result } from "effect"
import { For, Show, createEffect, createSignal, on, onCleanup } from "solid-js"
import { CodeExecutionClient, codeExecutionHttpLayer, type CodeExecution } from "../model/code-execution-client"
import { codePhaseLabel } from "./live-stages"
import "./run-clarification.css"

const statuses = {
  pending: "Ожидает запуска",
  running: "Готовится правка",
  succeeded: "Правка подготовлена",
  failed: "Правка не подготовлена",
} satisfies Record<CodeExecution["status"], string>

/** Explains actionable server failures with user-facing language. */
export function executionFailure(code: string | undefined) {
  switch (code) {
    case "no-model":
      return "Для Workflow не настроена модель изменения кода."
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
  const [receipt, setReceipt] = createSignal<CodeExecution>()
  const [busy, setBusy] = createSignal(false)
  const [requestError, setRequestError] = createSignal<string>()
  let poll: ReturnType<typeof setTimeout> | undefined

  onCleanup(() => {
    controller.abort()
    clearTimeout(poll)
    void runtime.dispose()
  })

  /** Retrieves the persisted receipt or starts once without retrying an ambiguous write. */
  async function load(method: "read" | "start") {
    if (busy() || controller.signal.aborted) return
    clearTimeout(poll)
    setBusy(true)
    setRequestError(undefined)
    try {
      const request = Effect.flatMap(CodeExecutionClient, (client) => client[method](props.runId))
      const result = await runtime.runPromise(Effect.result(request), { signal: controller.signal })
      if (controller.signal.aborted) return
      if (Result.isFailure(result)) {
        const code = result.failure.code
        setRequestError(code === "invalid-response" || code === "network-unavailable" || code === "service-unavailable"
          ? "Не удалось получить состояние. Обнови его перед повторным запуском."
          : executionFailure(code))
        return
      }
      setReceipt(result.success)
      props.onReceipt?.(result.success)
      if (result.success.status === "running") poll = setTimeout(() => void load("read"), 2_000)
    } catch {
      if (!controller.signal.aborted) setRequestError("Не удалось получить состояние. Обнови его перед повторным запуском.")
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  createEffect(on(() => props.refresh, () => void load("read")))

  return (
    <Show when={receipt()?.failure !== "unsupported-task" && (props.canStart || receipt()?.status !== "pending")}>
      <section class="clarification-panel" aria-label="Исполнение задачи" aria-busy={busy()}>
        <h3>Исполнение задачи</h3>
        <p role="status">
          <Show when={receipt()?.status} fallback={requestError() ? "Состояние неизвестно" : "Загрузка состояния…"}>
            {(status) => status() === "succeeded"
              ? receipt()?.review === "accepted"
                ? "Правка принята AI-ревью"
                : "Diff подготовлен · соответствие задаче не проверено"
              : status() === "running" ? codePhaseLabel(receipt()?.phase) : statuses[status()]}
          </Show>
        </p>
        <Show when={requestError()}>
          <p class="error-notice" role="alert">{requestError()}</p>
          <button type="button" class="button" disabled={busy()} onClick={() => void load("read")}>Обновить состояние</button>
        </Show>
        <Show when={props.canStart && (receipt()?.status === "pending" || receipt()?.failure === "no-model") && !requestError()}>
          <p>Workflow передаст задание и подобранные файлы в настроенный AI API. Запрос может расходовать квоту API. Правка сохранится в отдельном рабочем дереве Git.</p>
          <button type="button" class="button" disabled={busy()} onClick={() => void load("start")}>Запустить исправление</button>
        </Show>
        <Show when={receipt()?.status === "failed"}>
          <p class="error-notice" role="alert">{executionFailure(receipt()?.failure)}</p>
        </Show>
        <Show when={receipt()?.status === "succeeded" && receipt()} keyed>
          {(execution) => (
            <>
              <Show when={execution.branch}><p>Ветка правки <code>{execution.branch}</code></p></Show>
              <Show when={execution.worktree}><p>Рабочее дерево <code>{execution.worktree}</code></p></Show>
              <Show when={execution.revision}><p>Коммит <code>{execution.revision}</code></p></Show>
              <Show when={execution.modelId}><p>Модель <code>{execution.modelId}</code></p></Show>
              <Show when={execution.check === "passed"}><p>Проверка формата Git diff пройдена.</p></Show>
              <Show when={execution.review === "accepted"}><p>AI-ревью подтвердило соответствие задаче. Тесты приложения учитываются отдельно.</p></Show>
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
