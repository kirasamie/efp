import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import { Effect, ManagedRuntime, Result } from "effect"
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { CodeExecutionClient, codeExecutionHttpLayer, type CodeExecution, type CodeSelection } from "../model/code-execution-client"
import { codeView, repairReason, transitionCode, transitionRepair, type RepairState, type CodeOperation, type CodeState } from "./code-execution-machine"
import { CodeCosts, CodePlan, CodeSessions, CodeStart, PinnedModels } from "./code-sessions"
import { budgetFailure, CodeBudget } from "./code-budget"
import { codeStatus } from "./live-stages"
import { useWorkflowNavigation } from "./navigation"
import { runHref } from "./route"
import "./run-clarification.css"

/** Explains actionable server failures with user-facing language. */
export function executionFailure(code: string | undefined) {
  const reason = budgetFailure(code)
  if (reason) return reason
  switch (code) {
    case "provider-unconfigured":
    case "no-model":
      return "Проверь подключение AI API и доступность выбранных моделей на сервере Workflow."
    case "provider-auth":
      return "Провайдер отклонил авторизацию. Проверь ключ и права подключения."
    case "provider-rate-limit":
      return "Провайдер ограничил частоту запросов. Дождись снятия ограничения."
    case "checkpoint-mismatch":
      return "Сохранённые шаги не соответствуют текущей задаче. Подготовь новую попытку."
    case "invalid-assignment":
      return "План не распределяет файлы по исполнителям однозначно. Изменения не применены."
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

const feedbackLabels = {
  operator: "Вы запросили доработку",
  review: "Общее ревью отклонило правку",
  test: "Проверки завершились ошибкой",
  audit: "Итоговое ревью запросило изменения",
  ci: "Проверки CI завершились ошибкой",
}

/** Preparing a linked branch is idempotent and never starts the paid execution. */
export function CodeRepair(props: { parent: WorkflowRun; receipt: CodeExecution }) {
  const navigation = useWorkflowNavigation()
  const controller = new AbortController()
  const [state, setState] = createSignal<RepairState>({ type: "ready" })
  const status = () => state().type

  const reason = () => props.parent.status === "accepted" && props.receipt.attemptId === props.parent.runId &&
    props.receipt.revision === props.parent.baseRevision && repairReason(props.receipt, props.parent.retryOf)

  onCleanup(() => {
    setState((current) => transitionRepair(current, { type: "dispose" }))
    controller.abort()
  })

  /** A late reply cannot navigate away from another run or a different page. */
  async function prepare() {
    const source = reason()

    if (!source) return
    const before = state()
    const request = transitionRepair(before, { type: "prepare" })

    if (request === before) return
    const parent = props.parent
    setState(request)

    const result = await Effect.runPromise(
      Effect.flatMap(CodeExecutionClient, (client) => client.repair(parent, source)).pipe(
        Effect.provide(codeExecutionHttpLayer), Effect.timeout("30 seconds"), Effect.result,
      ),
      { signal: controller.signal },
    ).catch(() => undefined)

    if (controller.signal.aborted || state() !== request) return

    if (!result || Result.isFailure(result)) return setState(transitionRepair(request, { type: "failed" }))
    setState(transitionRepair(request, { type: "prepared" }))
    const route = navigation.route()

    if (route.runId === parent.runId && route.view === "pipeline" && reason() === source)
      navigation.navigate(runHref(result.success.runId))
  }

  return (
    <Show when={reason()}>{(source) => (
      <section class="clarification-panel" aria-label="Доработка по замечаниям" aria-busy={status() === "pending"}>
        <h3>{feedbackLabels[source()]}</h3>
        <Show when={source() === "operator"}>
          <p>При запуске доработки модели получат ваш комментарий и предыдущую версию правки. Проверьте текст перед отправкой.</p>
          <p>{props.receipt.humanReview?.comment}</p>
        </Show>
        <Show when={source() === "audit" && props.receipt.audit?.comment}>{(comment) => <p>{comment()}</p>}</Show>
        <p>Подготовка создаст связанную ветку с тем же заданием, файлами и моделями. Токены на этом шаге не расходуются.</p>
        <p>Запуск доработки подтверждается отдельно и оплачивается повторно.</p>
        <Show when={status() === "failed"}>
          <p role="alert" class="error-notice">Подготовку не удалось подтвердить. Проверь исходную ветку и состояние запуска. Повторный запрос откроет ту же доработку.</p>
        </Show>
        <button type="button" class="button" disabled={status() === "pending"} onClick={() => void prepare()}>
          {status() === "pending" ? "Готовим доработку…" : "Подготовить доработку"}
        </button>
      </section>
    )}</Show>
  )
}

/** Shows coding progress and requests execution only after an explicit user action. */
export function CodeExecutionPanel(props: {
  runId: string
  canStart: boolean
  refresh?: number
  evidence?: CodeExecution
  onReceipt?: (receipt: CodeExecution) => void
}) {
  const runtime = ManagedRuntime.make(codeExecutionHttpLayer)
  const controller = new AbortController()
  const [state, setState] = createSignal<CodeState>({ type: "idle" })
  const view = createMemo(() => codeView(state()))
  const receipt = () => view().receipt
  const costs = () => props.evidence ?? receipt()

  const requestError = createMemo(() => {
    const failure = view().failed

    if (!failure) return

    if (failure.method === "stop") return "Остановка правки не подтверждена. Обнови состояние перед повторной командой."

    if (failure.code === "provider-unconfigured" || failure.code === "budget-unavailable") return executionFailure(failure.code)

    if ((failure.method === "start" || failure.method === "estimate") && failure.code === "invalid-input") return "Проверь задание, пути файлов и доступность выбранных моделей."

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
    if ((method === "start" || method === "estimate" || method === "resume" || method === "suggest") && !props.canStart) return
    const before = state()
    const selection = method === "estimate" || method === "start" ? JSON.stringify(models ?? {}) : undefined
    const next = transitionCode(before, { type: "request", method, selection })

    if (next === before || next.type !== "loading") return
    setState(next)

    if (before.type === "loading") return
    clearTimeout(poll)
    const request = next.request

    const quoteId = next.receipt?.budget?.quoteId
    const program = Effect.flatMap(CodeExecutionClient, (client) =>
      method === "estimate" ? client.estimate(props.runId, models) : method !== "start" ? client[method](props.runId)
        : next.receipt?.repair ? client.startRepair(props.runId, quoteId) : client.start(props.runId, models, quoteId))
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
        <Show when={receipt()?.repair}>{(repair) => (
          <div class="code-sessions">
            <h4>Доработка по замечаниям</h4>
            <p>{feedbackLabels[repair().reason]} в исходной попытке.</p>
            <p>{repair().comment}</p>
            <Show when={repair().pullNumber}>{(number) => <p>PR №{number()}</p>}</Show>
            <Show when={repair().headSha}>{(sha) => <p>SHA <code>{sha()}</code></p>}</Show>
            <Show when={receipt()?.status === "pending"}>
              <p>Замечания сохранены. Доработка ещё не запущена. Файлы, модели и уровень усилий закреплены за исходной попыткой. Новый запуск оплачивается повторно.</p>
            </Show>
          </div>
        )}</Show>
        <Show when={receipt()?.reviewFeedback}>{(feedback) => (
          <div class="code-sessions">
            <h4>{receipt()?.failure === "review-rejected" ? "Замечания общего ревью" : "Комментарий общего ревью"}</h4>
            <p>{feedback()}</p>
          </div>
        )}</Show>
        <Show when={receipt()?.completedSteps !== undefined}>
          <p>Выполнено шагов модели {receipt()?.completedSteps}<Show when={view().total}>{(total) => " из " + total()}</Show></p>
        </Show>
        <Show when={receipt()?.models || receipt()?.roleProviders}>
          <PinnedModels models={receipt()?.models} providers={receipt()?.roleProviders} />
          <Show when={receipt()?.substitutions?.length}>
            <p>Для недоступных назначений сервер до запуска выбрал разрешённые модели того же класса.</p>
          </Show>
        </Show>
        <Show when={receipt()?.batch || receipt()?.subtasks?.length ? receipt() : undefined}>
          {(current) => <CodePlan receipt={current()} />}
        </Show>
        <Show when={(costs()?.usage || costs()?.phaseUsage || costs()?.audit) && costs()}>
          {(current) => <CodeCosts receipt={current()} />}
        </Show>
        <Show when={receipt()?.status !== "pending" && costs()?.budget}>
          {(budget) => <CodeBudget budget={budget()} />}
        </Show>
        <Show when={receipt()?.effort}>{(value) => <p>Профиль Auto · {value()}</p>}</Show>
        <Show when={requestError()}>
          <p class="error-notice" role="alert">{requestError()}</p>
          <button type="button" class="button" disabled={view().pending} onClick={() => void load("read")}>Обновить состояние</button>
        </Show>
        <Show when={props.canStart && (receipt()?.status === "pending" || receipt()?.failure === "no-model")}>
          <p>Workflow передаст задание и подобранные файлы в настроенный AI API. Запрос может расходовать квоту API. Правка сохранится в отдельном рабочем дереве Git.</p>
          <Show when={receipt()?.repair} fallback={
            <CodeStart disabled={view().pending || !view().showStart} models={receipt()?.manualModels} effortAvailable={receipt()?.effortAvailable}
              budgetRequired={receipt()?.budgetRequired} budget={receipt()?.budget} failure={receipt()?.failure}
              selection={view().selection} estimate={(models) => void load("estimate", models)}
              recovery={receipt()?.recovery} suggest={() => void load("suggest")}
              start={(models) => void load("start", models)} />
          }>
            <Show when={receipt()?.budget}>{(budget) => <CodeBudget budget={budget()} preview />}</Show>
            <Show when={receipt()?.failure}><p class="error-notice" role="alert">{executionFailure(receipt()?.failure)}</p></Show>
            <Show when={!receipt()?.budgetRequired || receipt()?.budget?.quoteId} fallback={
              <button type="button" class="button" disabled={view().pending || !view().showStart}
                onClick={() => void load("estimate")}>Рассчитать стоимость доработки</button>
            }>
              <button type="button" class="button" disabled={view().pending || !view().showStart}
                onClick={() => void load("start")}>Запустить доработку</button>
            </Show>
          </Show>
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
        <Show when={receipt()?.status === "failed" && receipt()?.retryAllowed === false}>
          <p role="alert">Повтор заблокирован. Сверь уже отправленные запросы и списания у провайдера.</p>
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
