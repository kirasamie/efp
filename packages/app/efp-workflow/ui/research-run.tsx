import type {
  WorkflowResearchReceipt,
  WorkflowResearchResponse,
  WorkflowRoutingCatalog,
  WorkflowRoutingSelection,
} from "@opencode/schema/efp-routing"
import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import { Effect, Result } from "effect"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import type { GitStartError } from "../model/git-start-client"
import { ResearchClient, researchHttpLayer } from "../model/research-client"
import { readRoutingCatalog, routingHttpLayer } from "../model/routing-client"
import { RunClarification } from "./run-clarification"

const statusLabels = {
  running: { label: "В работе", badge: "pending" },
  succeeded: { label: "Завершено", badge: "passed" },
  "awaiting-input": { label: "Нужно уточнение", badge: "pending" },
  failed: { label: "Ошибка", badge: "failed" },
  interrupted: { label: "Прервано", badge: "failed" },
} satisfies Record<WorkflowResearchReceipt["status"], { label: string; badge: string }>

const stepLabels = {
  pending: "Ожидает",
  running: "В работе",
  succeeded: "Завершено",
  failed: "Ошибка",
  skipped: "Пропущен",
} satisfies Record<WorkflowResearchReceipt["decision"], string>

const failures = {
  "provider-timeout": "Истекло время ожидания ответа роли.",
  "provider-rate-limit": "Роль достигла лимита запросов.",
  "provider-reasoning-unsupported": "Для подключения не задан формат передачи уровня reasoning.",
  "provider-unavailable": "Исполнитель роли недоступен.",
  "invalid-role-response": "Ответ роли не соответствует контракту.",
  "clarification-unavailable": "Не удалось сохранить уточнение для этого запуска.",
  "run-stopped": "Исходный запуск остановлен.",
  interrupted: "Исполнение прервалось.",
} satisfies Record<NonNullable<WorkflowResearchReceipt["failure"]>, string>

const efforts = ["low", "standard", "high"] as const
type Effort = (typeof efforts)[number]
type CatalogModel = WorkflowRoutingCatalog["models"][number]
type Reasoning = CatalogModel["reasoningEfforts"][number]

/** Identifies the selected catalog entry without guessing a provider or splitting a model ID. */
const modelKey = (model: CatalogModel) => JSON.stringify([model.providerId, model.modelId])

/** Displays and starts live research for the selected run. */
export function ResearchRun(props: {
  runId: string
  status: WorkflowRun["status"] | undefined
  canStart: boolean
  onChanged: () => void
}) {
  const [snapshot, setSnapshot] = createSignal<WorkflowResearchResponse>()
  const [pending, setPending] = createSignal<"read" | "start">()
  const [error, setError] = createSignal<GitStartError["code"]>()
  const [checkpointStatus, setCheckpointStatus] = createSignal<WorkflowRun["status"]>()
  const [mode, setMode] = createSignal<Effort | "manual">("standard")
  const [models, setModels] = createSignal<readonly CatalogModel[]>([])
  const [chosenModel, setChosenModel] = createSignal("")
  const live = () => snapshot()?.enabled && snapshot()?.mode === "live"
  const receipt = () => {
    const saved = snapshot()?.receipt
    return saved?.mode === "live" ? saved : undefined
  }
  const [reasoning, setReasoning] = createSignal<Reasoning>()
  const selectedModel = () => models().find((item) => modelKey(item) === chosenModel())
  const selection = (): WorkflowRoutingSelection | undefined => {
    const effort = mode()
    if (effort !== "manual") return { mode: "auto", effort }
    const model = selectedModel()
    if (!model) return
    const depth = reasoning()
    return {
      mode: "manual",
      model: { providerId: model.providerId, modelId: model.modelId },
      ...(depth && model.reasoningEfforts.includes(depth) ? { reasoning: depth } : {}),
    }
  }
  const checkpointId = () => {
    const current = receipt()
    return current?.status === "awaiting-input" ? current.checkpointId : undefined
  }
  const canContinue = () => live() && !!checkpointId() && checkpointStatus() === "accepted" && props.canStart
  const canStart = () => live() && !snapshot()?.receipt && props.canStart
  const reads = new AbortController()
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  onMount(() => {
    void perform("read")
    void Effect.runPromise(readRoutingCatalog().pipe(Effect.result, Effect.provide(routingHttpLayer)), {
      signal: reads.signal,
    })
      .then((result) => {
        if (!disposed && Result.isSuccess(result)) setModels(result.success.models.filter((model) => model.available))
      })
      .catch(() => undefined)
  })
  onCleanup(() => {
    disposed = true
    reads.abort()
    clearTimeout(timer)
  })

  /** Cancels reads on cleanup while allowing an explicit start to finish on the server. */
  async function perform(action: "read" | "start") {
    if (disposed || pending() || (action === "start" && !canStart() && !canContinue())) return
    clearTimeout(timer)
    setPending(action)
    setError(undefined)
    const chosen = canContinue() ? undefined : selection()
    const displayed = snapshot()
    const program = Effect.flatMap(ResearchClient, (client) =>
      action === "read"
        ? client.read(props.runId)
        : client.start(props.runId, {
            selection: chosen,
            mode: "live",
            connectionId: displayed?.connectionId,
          }),
    ).pipe(Effect.result, Effect.provide(researchHttpLayer))
    try {
      const result = await Effect.runPromise(program, action === "read" ? { signal: reads.signal } : undefined)
      if (disposed) return
      if (Result.isFailure(result)) {
        setError(result.failure.code)
        return
      }
      setSnapshot(result.success)
      if (action === "start") props.onChanged()
      if (result.success.receipt?.mode === "live" && result.success.receipt.status === "running")
        timer = setTimeout(() => void perform("read"), 2_000)
    } catch {
      if (!disposed) setError("service-unavailable")
    } finally {
      if (!disposed) setPending(undefined)
    }
  }

  return (
    <section class="report-panel" aria-labelledby="research-run-heading">
      <div class="section-heading">
        <h2 id="research-run-heading">Исследование темы</h2>
        <Show when={receipt()}>
          {(receipt) => (
            <span class={`badge ${statusLabels[receipt().status].badge}`}>{statusLabels[receipt().status].label}</span>
          )}
        </Show>
      </div>
      <dl class="run-results-meta">
        <Show when={snapshot() && !live()}>
          <div>
            <dt>Доступность</dt>
            <dd>AI API не подключён для выполнения анализа.</dd>
          </div>
        </Show>
        <Show when={live() && snapshot()?.receipt && !receipt()}>
          <div>
            <dt>Доступность</dt>
            <dd>Для анализа через AI API создай новый запуск.</dd>
          </div>
        </Show>
        <Show when={receipt()}>
          {(receipt) => (
            <>
              <div>
                <dt>Decision · {stepLabels[receipt().decision]}</dt>
                <dd>
                  <Show when={receipt().plan.decision} fallback="Без вызова модели">
                    {(model) => (
                      <code>
                        {model().providerId} / {model().modelId}
                      </code>
                    )}
                  </Show>
                </dd>
              </div>
              <div>
                <dt>Researcher · {stepLabels[receipt().researcher]}</dt>
                <dd>
                  <code>
                    {receipt().plan.researcher.providerId} / {receipt().plan.researcher.modelId}
                  </code>
                </dd>
              </div>
              <For each={["decision", "researcher"] as const}>
                {(role) => (
                  <Show when={receipt().usage?.[role]}>
                    {(usage) => (
                      <div>
                        <dt>{role === "decision" ? "Decision" : "Researcher"} · токены</dt>
                        <dd>
                          {usage().inputTokens} вход · {usage().outputTokens} выход
                        </dd>
                      </div>
                    )}
                  </Show>
                )}
              </For>
              <Show when={checkpointId() ? undefined : receipt().question}>
                {(question) => (
                  <div>
                    <dt>Вопрос</dt>
                    <dd>{question()}</dd>
                  </div>
                )}
              </Show>
              <Show when={receipt().result}>
                {(result) => (
                  <>
                    <div>
                      <dt>Результат</dt>
                      <dd>{result().summary}</dd>
                    </div>
                    <For each={result().evidence}>
                      {(evidence) => (
                        <div>
                          <dt>
                            <code>{evidence.sourceId}</code>
                          </dt>
                          <dd>{evidence.excerpt}</dd>
                        </div>
                      )}
                    </For>
                  </>
                )}
              </Show>
              <Show when={receipt().failure}>
                {(failure) => (
                  <div>
                    <dt>Причина</dt>
                    <dd>{failures[failure()]}</dd>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </dl>
      <Show when={checkpointId()} keyed>
        {(id) => (
          <div data-checkpoint={id} hidden={checkpointStatus() === "accepted"}>
            <RunClarification
              runId={props.runId}
              onStatus={(status) => {
                setCheckpointStatus(status)
                if (status !== props.status) props.onChanged()
              }}
            />
          </div>
        )}
      </Show>
      <div class="run-results-meta">
        <Show when={pending()}>
          {(action) => (
            <div role="status">{action() === "start" ? "Выполняем исследование…" : "Читаем результат…"}</div>
          )}
        </Show>
        <Show when={error()}>
          {(code) => (
            <div role="alert">
              {code() === "budget-unavailable"
                ? "Сервер не может зарезервировать расходы исследования в пределах лимита задачи. Запрос не отправлен."
                : code() === "request-conflict"
                ? "Режим или подключение изменились. Обнови состояние исследования."
                : code() === "invalid-transition"
                  ? "Для исследования нужен принятый запуск с доступным маршрутом."
                  : "Не удалось получить результат исследования."}
            </div>
          )}
        </Show>
        <Show when={canStart() || canContinue()}>
          <div>
            <Show when={!canContinue()}>
              <label>
                Режим исследования
                <select
                  aria-label="Режим исследования"
                  value={mode()}
                  onChange={(event) => {
                    const value = event.currentTarget.value
                    const effort = efforts.find((candidate) => candidate === value)
                    if (value === "manual") setMode(value)
                    else if (effort) setMode(effort)
                  }}
                >
                  <option value="low">Auto Low</option>
                  <option value="standard">Auto Standard</option>
                  <option value="high">Auto High</option>
                  <option value="manual">Manual</option>
                </select>
              </label>
              <Show when={mode() === "manual"}>
                <label>
                  Модель
                  <select
                    aria-label="Модель"
                    value={chosenModel()}
                    onChange={(event) => {
                      setChosenModel(event.currentTarget.value)
                      setReasoning(undefined)
                    }}
                  >
                    <option value="">Выбери модель</option>
                    <For each={models()}>
                      {(model) => (
                        <option value={modelKey(model)}>
                          {model.providerId} / {model.modelId}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
                <Show when={selectedModel()?.reasoningEfforts.length}>
                  <label>
                    Глубина рассуждения
                    <select
                      aria-label="Глубина рассуждения"
                      value={reasoning() ?? ""}
                      onChange={(event) => {
                        const value = event.currentTarget.value
                        setReasoning(selectedModel()?.reasoningEfforts.find((item) => item === value))
                      }}
                    >
                      <option value="">По умолчанию</option>
                      <For each={selectedModel()?.reasoningEfforts}>
                        {(item) => <option value={item}>{item}</option>}
                      </For>
                    </select>
                  </label>
                </Show>
              </Show>
            </Show>
            <button
              type="button"
              class="button"
              disabled={!!pending() || (!canContinue() && !selection())}
              onClick={() => void perform("start")}
            >
              {canContinue() ? "Продолжить исследование" : "Запустить анализ"}
            </button>
          </div>
        </Show>
        <Show when={checkpointId() && checkpointStatus() === "accepted"}>
          <p>Ответ сохранён. Продолжение запускает только Researcher.</p>
        </Show>
        <Show when={error() || receipt()?.status === "running"}>
          <div>
            <button type="button" class="button" disabled={!!pending()} onClick={() => void perform("read")}>
              Обновить состояние
            </button>
          </div>
        </Show>
      </div>
    </section>
  )
}
