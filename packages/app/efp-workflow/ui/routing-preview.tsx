import type {
  WorkflowRoutingCatalog,
  WorkflowRoutingDecision,
  WorkflowRoutingPreview,
} from "@opencode/schema/efp-routing"
import { uuid } from "@opencode/util/uuid"
import { Effect, ManagedRuntime, Result } from "effect"
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { GitStartError } from "../model/git-start-client"
import { previewRouting, readRoutingCatalog, routingHttpLayer, type RoutingClient } from "../model/routing-client"
import { routingRequestView, transitionRoutingRequest, type RoutingRequest } from "./routing-preview-machine"
import "./routing-preview.css"

type Selection = WorkflowRoutingPreview["selection"]
type AutoEffort = Extract<Selection, { mode: "auto" }>["effort"]
type Reasoning = NonNullable<Extract<Selection, { mode: "manual" }>["reasoning"]>
type Model = WorkflowRoutingCatalog["models"][number]
type Planned = Extract<WorkflowRoutingDecision, { kind: "planned" }>
type Blocked = Extract<WorkflowRoutingDecision, { kind: "blocked" }>

const roles: Record<Planned["steps"][number]["role"], string> = {
  decision: "Анализ",
  developer: "Разработка",
  researcher: "Исследование",
  reviewer: "Ревью",
  tests: "Тестирование",
}

const intents: Record<Planned["intent"], string> = {
  "code-change": "Изменение кода",
  research: "Исследование",
  question: "Вопрос",
}

const autoEfforts: Record<AutoEffort, string> = {
  low: "Low",
  standard: "Standard",
  high: "High",
}

const reasoningEfforts: Record<Reasoning, string> = {
  low: "Низкая",
  medium: "Средняя",
  high: "Высокая",
}

const blockers: Record<Blocked["reason"], string> = {
  "profile-unavailable": "Профиль моделей недоступен. Проверь настройки локального сервиса.",
  "model-unavailable": "Назначенная модель недоступна. Обнови профиль или выбери доступную модель в режиме Manual.",
  "model-class-mismatch": "Класс назначенной модели не соответствует профилю. Проверь назначение для этой роли.",
  "reasoning-unsupported": "Эта модель не поддерживает выбранную глубину рассуждения.",
  "unsupported-modality": "Предпросмотр поддерживает только текстовые задачи.",
}

/** Keys an option by the exact provider and model pair from the local catalog. */
function modelKey(model: Model) {
  return JSON.stringify([model.providerId, model.modelId])
}

/** Shows the ordered route and keeps individual model assignments in a disclosure. */
function RoutingDecisionView(props: { readonly decision: WorkflowRoutingDecision }) {
  const decision = props.decision

  switch (decision.kind) {
    case "local-reply":
      return <p>Локальный ответ: {decision.message}</p>
    case "needs-input":
      return (
        <p>
          {decision.reason === "publication-intent"
            ? "В какой репозиторий и ветку нужно опубликовать изменения? Публикация запускается отдельным действием."
            : "Что нужно сделать: ответить на вопрос, исследовать тему или изменить код?"}
        </p>
      )
    case "blocked":
      return (
        <p>
          {decision.role ? `${roles[decision.role]}. ` : ""}
          {blockers[decision.reason]}
        </p>
      )
    case "planned":
      return (
        <div class="routing-plan">
          <div class="routing-plan-summary">
            <strong>{intents[decision.intent]}</strong>
            <span>
              Профиль <code>{decision.profileVersion}</code>
            </span>
          </div>
          <ol class="routing-steps" aria-label="Шаги маршрута">
            <For each={decision.steps}>{(step) => <li>{roles[step.role]}</li>}</For>
          </ol>
          <Show when={decision.intent === "code-change"}>
            <p>Модели обрабатывают текст без прямого доступа к инструментам. Сервер применяет правку и выполняет проверки отдельно.</p>
            <p>Этапы могут включать несколько обращений. В Low два шага анализа выполняет модель разработчика. Расчёт с учётом файлов и итогового аудита доступен на этапе разработки при включённом лимите.</p>
          </Show>
          <details>
            <summary>Модели и параметры</summary>
            <dl class="routing-assignments">
              <For each={decision.steps}>
                {(step) => (
                  <>
                    <dt>{roles[step.role]}</dt>
                    <dd>
                      <Show when={step.model} fallback="Локальный шаг">
                        {(model) => (
                          <code>
                            {model().providerId} · {model().modelId}
                          </code>
                        )}
                      </Show>
                      <Show when={step.reasoning}>{(effort) => <span> · {reasoningEfforts[effort()]}</span>}</Show>
                      <Show when={step.fallback}><span> · Основная модель недоступна, выбран разрешённый резерв того же класса.</span></Show>
                    </dd>
                  </>
                )}
              </For>
              <dt>Максимум доработок</dt>
              <dd>{decision.maxRevisions}</dd>
            </dl>
          </details>
        </div>
      )
  }
}

/** Previews the current Git task with the local routing service. */
export function RoutingPreview(props: { readonly task: string }) {
  const id = createUniqueId()
  const runtime = ManagedRuntime.make(routingHttpLayer)
  const catalogAbort = new AbortController()
  let previewAbort: AbortController | undefined
  const [form, setForm] = createStore({
    mode: "auto" as Selection["mode"],
    effort: "standard" as AutoEffort,
    model: "",
    reasoning: "" as Reasoning | "",
  })
  const [catalogState, setCatalogState] = createSignal<RoutingRequest<WorkflowRoutingCatalog>>({ type: "idle" })
  const [previewState, setPreviewState] = createSignal<RoutingRequest<WorkflowRoutingDecision>>({ type: "idle" })
  const catalog = createMemo(() => routingRequestView(catalogState()))
  const preview = createMemo(() => routingRequestView(previewState()))
  const models = createMemo(() => catalog().value?.models.filter((model) => model.available) ?? [])
  const selectedModel = createMemo(() => models().find((model) => modelKey(model) === form.model))
  const task = createMemo(() => props.task.trim())
  const selection = createMemo<Selection | undefined>(() => {
    if (form.mode === "auto") return { mode: "auto", effort: form.effort }
    const model = selectedModel()
    if (!model) return
    const selected = { mode: "manual", model: { modelId: model.modelId, providerId: model.providerId } } as const
    const reasoning = form.reasoning
    if (reasoning && model.reasoningEfforts.includes(reasoning)) return { ...selected, reasoning }
    return selected
  })

  /** Bounds each local request and propagates cleanup to the Effect runtime. */
  function run<A>(program: Effect.Effect<A, GitStartError, RoutingClient>, signal: AbortSignal) {
    return runtime.runPromise(Effect.result(program.pipe(Effect.timeout("8 seconds"))), { signal })
  }

  /** Reads the model list used by Manual and exposes a retry on transport failure. */
  async function loadCatalog() {
    const attempt = uuid()
    const next = transitionRoutingRequest(catalogState(), { type: "start", id: attempt })
    if (next === catalogState()) return
    setCatalogState(next)

    try {
      const result = await run(readRoutingCatalog(), catalogAbort.signal)
      if (Result.isSuccess(result)) {
        setCatalogState((state) =>
          transitionRoutingRequest(state, { type: "success", id: attempt, value: result.success }),
        )
        return
      }
    } catch {
      // Disposal invalidates the attempt in the request state.
    }
    setCatalogState((state) => transitionRoutingRequest(state, { type: "failure", id: attempt }))
  }

  /** Sends one explicit preview for the current text and model selection. */
  async function submitPreview() {
    const chosen = selection()
    const description = task()
    if (!description || !chosen) return

    const attempt = uuid()
    const next = transitionRoutingRequest(previewState(), { type: "start", id: attempt })
    if (next === previewState()) return
    setPreviewState(next)
    const controller = new AbortController()
    previewAbort = controller

    try {
      const result = await run(previewRouting({ task: description, selection: chosen }), controller.signal)
      if (Result.isSuccess(result)) {
        setPreviewState((state) =>
          transitionRoutingRequest(state, { type: "success", id: attempt, value: result.success }),
        )
        return
      }
    } catch {
      // Editing or leaving the panel invalidates the attempt in the request state.
    }
    setPreviewState((state) => transitionRoutingRequest(state, { type: "failure", id: attempt }))
  }

  onMount(() => void loadCatalog())
  createEffect(
    on(
      [task, selection],
      () => {
        setPreviewState((state) => transitionRoutingRequest(state, { type: "reset" }))
        previewAbort?.abort()
      },
      { defer: true },
    ),
  )
  onCleanup(() => {
    setCatalogState((state) => transitionRoutingRequest(state, { type: "dispose" }))
    setPreviewState((state) => transitionRoutingRequest(state, { type: "dispose" }))
    catalogAbort.abort()
    previewAbort?.abort()
    void runtime.dispose()
  })

  return (
    <section class="routing-preview" aria-labelledby={`${id}-heading`}>
      <header>
        <h3 id={`${id}-heading`}>Предпросмотр маршрута</h3>
        <p>Показывает план до запуска. Расход токенов — 0.</p>
      </header>
      <div class="routing-fields">
        <label>
          Режим
          <select
            value={form.mode}
            onChange={(event) => setForm("mode", event.currentTarget.value === "manual" ? "manual" : "auto")}
          >
            <option value="auto">Auto</option>
            <option value="manual">Manual</option>
          </select>
        </label>
        <Show
          when={form.mode === "auto"}
          fallback={
            <>
              <label>
                Модель
                <select
                  value={form.model}
                  disabled={models().length === 0}
                  onChange={(event) => setForm({ model: event.currentTarget.value, reasoning: "" })}
                >
                  <option value="">Выбери модель</option>
                  <For each={models()}>
                    {(model) => (
                      <option value={modelKey(model)}>
                        {model.providerId} · {model.modelId}
                      </option>
                    )}
                  </For>
                </select>
              </label>
              <Show when={selectedModel()?.reasoningEfforts.length}>
                <label>
                  Глубина рассуждения
                  <select
                    value={form.reasoning}
                    onChange={(event) => {
                      const value = event.currentTarget.value
                      const effort = selectedModel()?.reasoningEfforts.find((option) => option === value)
                      setForm("reasoning", effort ?? "")
                    }}
                  >
                    <option value="">По умолчанию модели</option>
                    <For each={selectedModel()?.reasoningEfforts}>
                      {(effort) => <option value={effort}>{reasoningEfforts[effort]}</option>}
                    </For>
                  </select>
                </label>
              </Show>
            </>
          }
        >
          <label>
            Effort
            <select
              value={form.effort}
              onChange={(event) => {
                const value = event.currentTarget.value
                if (value === "low" || value === "standard" || value === "high") setForm("effort", value)
              }}
            >
              <option value="low">{autoEfforts.low}</option>
              <option value="standard">{autoEfforts.standard}</option>
              <option value="high">{autoEfforts.high}</option>
            </select>
          </label>
        </Show>
      </div>
      <Show when={form.mode === "manual" && catalog().pending}>
        <p role="status">Загружаем модели…</p>
      </Show>
      <Show when={form.mode === "manual" && catalog().error}>
        <div class="routing-actions">
          <p role="alert">Каталог моделей временно недоступен.</p>
          <button type="button" class="button" onClick={() => void loadCatalog()}>
            Повторить загрузку
          </button>
        </div>
      </Show>
      <Show when={form.mode === "manual" && catalog().value}>
        {(value) => (
          <Show when={models().length === 0}>
            <p role="status">
              {value().status === "ready" ? "В профиле нет доступных моделей." : blockers["profile-unavailable"]}
            </p>
          </Show>
        )}
      </Show>
      <div class="routing-submit">
        <button
          type="button"
          class="button"
          disabled={!task() || !selection() || preview().pending}
          onClick={() => void submitPreview()}
        >
          {preview().pending ? "Подбираем маршрут…" : "Показать маршрут"}
        </button>
        <div class="routing-result" role="status" aria-atomic="false">
          <Show when={preview().pending}>
            <p>Готовим предпросмотр…</p>
          </Show>
          <Show when={preview().error}>
            <p>Не удалось получить маршрут. Повтори попытку.</p>
          </Show>
          <Show when={preview().value} keyed>
            {(decision) => <RoutingDecisionView decision={decision} />}
          </Show>
        </div>
      </div>
    </section>
  )
}
