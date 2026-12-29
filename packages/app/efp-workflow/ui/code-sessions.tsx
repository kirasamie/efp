import { createMemo, createSignal, For, Index, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { CodeExecution, CodeSelection, CodeSession, CodeUsage } from "../model/code-execution-client"
import { batchDraft, usageParts } from "./code-execution-machine"
import { budgetFailure, CodeBudget } from "./code-budget"
import "./code-sessions.css"

const roles = {
  decision: { title: "Аналитик", phase: "analysing" },
  developer: { title: "Разработчик", phase: "editing" },
  reviewer: { title: "Ревьюер", phase: "reviewing" },
} satisfies Record<CodeSession["role"], { title: string; phase: CodeExecution["phase"] }>

const roleIds = ["decision", "developer", "reviewer"] as const

/** Allows only explicit selections from the current server list, never a free-form endpoint. */
export function CodeStart(props: {
  models: CodeExecution["manualModels"]
  recovery?: CodeExecution["recovery"]
  suggest?: () => void
  effortAvailable?: boolean
  disabled: boolean
  budgetRequired?: boolean
  budget?: CodeExecution["budget"]
  selection?: string
  failure?: string
  estimate?: (models: CodeSelection) => void
  start: (models: CodeSelection) => void
}) {
  const [choices, setChoice] = createStore({ decision: "", developer: "", reviewer: "" })
  const [effort, setEffort] = createSignal<CodeSelection["effort"]>("standard")
  const [draft, setDraft] = createStore({ enabled: false, edit: "", create: "" })
  const paths = createMemo(() => batchDraft(draft))
  const missing = (role: CodeSession["role"]) => !!choices[role] && !props.models?.some(({ id }) => id === choices[role])
  const stale = () => roleIds.some(missing)
  const automatic = () => !draft.enabled && effort() === "standard" && roleIds.every((role) => !choices[role])

  const selection = createMemo(() => {
    const models: CodeSelection = {}

    if (paths().batch) models.batch = paths().batch

    if (props.effortAvailable && effort() !== "standard") models.effort = effort()

    for (const role of roleIds) if (choices[role]) models[role] = choices[role]
    return models
  })
  const current = () => props.selection === JSON.stringify(selection())
  const needsEstimate = () => props.budgetRequired && (!current() || !props.budget?.quoteId)

  function submit() {
    if (props.disabled || stale() || paths().error) return
    if (needsEstimate()) return props.estimate?.(selection())
    props.start(selection())
  }

  return (
    <>
      <fieldset class="code-models" disabled={props.disabled}>
        <legend>Модели по ролям</legend>
        <Show when={automatic() && props.recovery}>{(hint) => (
          <div aria-live="polite">
            <p>В прошлой попытке роль «{roles[hint().role].title}» не справилась с задачей на <code>{hint().previous}</code>. Auto может выбрать её снова.</p>
            <Show when={hint().unavailable}><p>Не удалось подобрать совместимую замену. Проверь каталог или выбери модель вручную.</p></Show>
            <Show when={hint().model} fallback={
              <button type="button" class="button" onClick={() => props.suggest?.()}>Подобрать другую модель без генерации</button>
            }>{(model) => <>
              <p>Для этой роли доступна <code>{model()}</code>. Остальные роли сохранят прежнюю модель. Весь запуск пройдёт заново и может стоить дороже.</p>
              <button type="button" class="button" onClick={() => props.start({ replacement: model() })}>Запустить с заменой одной модели</button>
            </>}</Show>
          </div>
        )}</Show>
        <Show when={props.effortAvailable}>
          <label>
            Уровень Auto
            <select value={effort()} onChange={(event) => {
              const value = event.currentTarget.value

              if (value === "low" || value === "standard" || value === "high") setEffort(value)
            }}>
              <option value="low">Low</option>
              <option value="standard">Standard</option>
              <option value="high">High</option>
            </select>
          </label>
          <Show when={effort() === "low"}><p>Для анализа используется модель разработчика из профиля Low.</p></Show>
          <Show when={effort() === "high"}><p>Модели профиля High могут стоить дороже.</p></Show>
        </Show>
        <For each={roleIds}>{(role) => (
          <label>
            {roles[role].title}
            <select disabled={!props.models?.length && !missing(role)} onChange={(event) => setChoice(role, event.currentTarget.value)}>
              <option value="" selected={!choices[role]}>Auto</option>
              <Show when={missing(role)}><option selected disabled value={choices[role]}>Модель недоступна</option></Show>
              <For each={props.models}>{(model) => (
                <option value={model.id} selected={model.id === choices[role]}>
                  {model.label !== model.id ? model.label + " · " + model.id : model.id}
                </option>
              )}</For>
            </select>
          </label>
        )}</For>
        <Show when={!props.models?.length}><p>На сервере нет моделей для ручного выбора.</p></Show>
        <Show when={stale()}><p role="alert">Список обновился. Выбери доступную модель или Auto.</p></Show>
      </fieldset>
      <fieldset class="code-models code-batch" disabled={props.disabled}>
        <label class="code-batch-toggle">
          <input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft("enabled", event.currentTarget.checked)} />
          Многофайловая задача
        </label>
        <Show when={draft.enabled}>
          <p>Исполнители работают по очереди в отдельных сессиях. После всех правок проходит общее ревью. Несколько исполнителей могут стоить дороже.</p>
          <details open>
            <summary>Пути файлов · {paths().count} из 12</summary>
            <p>По одному пути от корня проекта на строку. Оставь оба списка пустыми, чтобы файлы выбрал аналитик.</p>
            <p>Все указанные файлы обязательны. Новые модули можно создать только по указанным путям в существующих папках. Сервер проверит пути.</p>
            <label>
              Существующие файлы
              <textarea rows={3} value={draft.edit} spellcheck={false} placeholder="src/app.ts"
                onInput={(event) => setDraft("edit", event.currentTarget.value)} />
            </label>
            <label>
              Новые модули
              <textarea rows={3} value={draft.create} spellcheck={false} placeholder="src/feature.ts"
                onInput={(event) => setDraft("create", event.currentTarget.value)} />
            </label>
          </details>
          <Show when={paths().error}>{(error) => <p role="alert" class="error-notice">{error()}</p>}</Show>
        </Show>
      </fieldset>
      <Show when={props.budgetRequired}>
        <Show when={current() && props.budget} fallback={<p>Сначала рассчитай расход с выбранными моделями и файлами. Расчёт не вызывает модели.</p>}>
          {(budget) => <CodeBudget budget={budget()} preview />}
        </Show>
        <Show when={current() && budgetFailure(props.failure)}>{(reason) => <p role="alert" class="error-notice">{reason()}</p>}</Show>
      </Show>
      <button type="button" class="button" disabled={props.disabled || stale() || !!paths().error} onClick={submit}>
        {needsEstimate() ? "Рассчитать стоимость" : "Запустить исправление"}
      </button>
    </>
  )
}

/** Shows the server's frozen IDs, including roles that were left on automatic selection. */
export function PinnedModels(props: { models?: CodeExecution["models"]; providers?: CodeExecution["roleProviders"] }) {
  return (
    <div class="code-sessions">
      <h4>{props.models ? "Закреплённые модели" : "Провайдеры по ролям"}</h4>
      <dl>
        <For each={roleIds}>{(role) => <>
          <dt>{roles[role].title}</dt>
          <dd>
            <Show when={props.models}>{(models) => <code>{models()[role]}</code>}</Show>
            <Show when={props.providers}>{(providers) => <div>Провайдер · <code>{providers()[role]}</code></div>}</Show>
          </dd>
        </>}</For>
      </dl>
    </div>
  )
}

/** A recorded model step is evidence of activity, not approval of the patch. */
function sessionLabel(receipt: CodeExecution, session: CodeSession) {
  if (receipt.status === "running" && receipt.phase === roles[session.role].phase &&
      (session.workerIndex === undefined || session.messageIds.length > session.stepIds.length)) return "В работе"

  if (session.messageIds.length > session.stepIds.length) return "Шаг не подтверждён"

  if (session.stepIds.length) return "Шаг записан"

  return "Сессия создана"
}

/** Keeps each role's disclosure open across receipt refreshes and shows only recorded IDs. */
export function CodeSessions(props: { receipt: CodeExecution }) {
  return (
    <div class="code-sessions">
      <h4>Сессии OpenCode</h4>
      <Show when={props.receipt.attemptId}>{(attempt) => (
        <details>
          <summary>Задача и попытка</summary>
          <dl>
            <dt>Задача</dt><dd><code>{props.receipt.taskId}</code></dd>
            <dt>Попытка</dt><dd><code>{attempt()}</code></dd>
            <dt>Профиль</dt><dd><code>{props.receipt.profile}</code></dd>
          </dl>
        </details>
      )}</Show>
      <Index each={props.receipt.sessions}>{(session) => (
        <details>
          <summary>
            {roles[session().role].title}{session().workerIndex !== undefined ? " №" + (Number(session().workerIndex) + 1) : ""} · {sessionLabel(props.receipt, session())}
          </summary>
          <UsageLine usage={session()} />
          <dl>
            <dt>Сессия</dt><dd><code>{session().sessionId}</code></dd>
            <Show when={session().parentSessionId}>{(parent) => (
              <><dt>Родитель</dt><dd><code>{parent()}</code></dd></>
            )}</Show>
            <For each={session().messageIds}>{(id) => <><dt>Сообщение</dt><dd><code>{id}</code></dd></>}</For>
            <For each={session().stepIds}>{(id) => <><dt>Ответ</dt><dd><code>{id}</code></dd></>}</For>
          </dl>
        </details>
      )}</Index>
    </div>
  )
}

/** Present the recorded plan independently from sessions, which may not have started yet. */
export function CodePlan(props: { receipt: CodeExecution }) {
  const batch = () => props.receipt.batch

  return (
    <div class="code-sessions code-plan">
      <h4>Многофайловая задача</h4>
      <Show when={batch()}>{(scope) => (
        <Show when={scope().edit.length + scope().create.length} fallback={<p>Файлы выбирает аналитик.</p>}>
          <details>
            <summary>Указанные файлы · {scope().edit.length + scope().create.length}</summary>
            <For each={scope().edit}>{(path) => <div>Изменить · <code>{path}</code></div>}</For>
            <For each={scope().create}>{(path) => <div>Создать · <code>{path}</code></div>}</For>
          </details>
        </Show>
      )}</Show>
      <Show when={props.receipt.subtasks?.length}>
        <p>Подзадачи выполняются по очереди. После них проходит общее ревью.</p>
        <ol>
          <Index each={props.receipt.subtasks}>{(task) => {
            const session = () => props.receipt.sessions?.find((item) => item.workerIndex === task().workerIndex)

            return (
              <li value={task().workerIndex + 1}>
                <strong>{task().goal}</strong>
                <For each={task().paths}>{(path) => <div><code>{path}</code></div>}</For>
                <Show when={session()}>{(current) => <>
                  <div>Разработчик №{task().workerIndex + 1} · {sessionLabel(props.receipt, current())}</div>
                  <UsageLine usage={current()} />
                </>}</Show>
              </li>
            )
          }}</Index>
        </ol>
      </Show>
    </div>
  )
}

/** Show only actual observations. A zero charge and an unreported charge have different meanings. */
function UsageLine(props: { usage: CodeUsage; label?: string }) {
  const parts = () => usageParts(props.usage)

  const measured = () => props.usage.knownTokens !== undefined || props.usage.inputTokens !== undefined ||
    props.usage.cachedTokens !== undefined || props.usage.outputTokens !== undefined || props.usage.cost !== undefined

  return (
    <Show when={measured()}>
      <div class="code-usage">
        <Show when={props.label}><strong>{props.label}</strong></Show>
        <span>Токены · {parts().total ?? "нет данных"}</span>
        <Show when={props.usage.inputTokens !== undefined || props.usage.cachedTokens !== undefined || props.usage.outputTokens !== undefined}>
          <span>Вход · {props.usage.inputTokens ?? "нет данных"} (без кэша {parts().uncached ?? "нет данных"}, из кэша {props.usage.cachedTokens ?? "нет данных"})</span>
          <span>Выход · {props.usage.outputTokens ?? "нет данных"}</span>
        </Show>
        <span>Стоимость · {props.usage.cost === undefined ? "нет данных" : [props.usage.cost, props.usage.currency].join(" ").trim()}</span>
        <Show when={props.usage.measuredAttempts !== undefined && props.usage.totalAttempts !== undefined && props.usage.measuredAttempts !== props.usage.totalAttempts}>
          <span>Учтено запросов · {props.usage.measuredAttempts} из {props.usage.totalAttempts}</span>
        </Show>
      </div>
    </Show>
  )
}

/** Totals come from the server. Sessions and phases describe the same requests, so never add them together. */
export function CodeCosts(props: { receipt: CodeExecution }) {
  return (
    <div class="code-sessions">
      <Show when={props.receipt.usage}>{(usage) => <UsageLine label="Расход на подготовку правки" usage={usage()} />}</Show>
      <Show when={props.receipt.phaseUsage}>{(phases) => (
        <details>
          <summary>Расход по этапам</summary>
          <Show when={phases().analysing}>{(usage) => <UsageLine label="Анализ" usage={usage()} />}</Show>
          <Show when={phases().editing}>{(usage) => <UsageLine label="Разработка" usage={usage()} />}</Show>
          <Show when={phases().reviewing}>{(usage) => <UsageLine label="Общее ревью" usage={usage()} />}</Show>
        </details>
      )}</Show>
      <Show when={props.receipt.audit}>{(audit) => <UsageLine label="Итоговое ревью" usage={audit()} />}</Show>
    </div>
  )
}
