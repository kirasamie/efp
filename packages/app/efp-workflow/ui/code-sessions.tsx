import { createSignal, For, Index, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { CodeExecution, CodeSelection, CodeSession } from "../model/code-execution-client"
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
  start: (models: CodeSelection) => void
}) {
  const [choices, setChoice] = createStore({ decision: "", developer: "", reviewer: "" })
  const [effort, setEffort] = createSignal<CodeSelection["effort"]>("standard")
  const missing = (role: CodeSession["role"]) => !!choices[role] && !props.models?.some(({ id }) => id === choices[role])
  const stale = () => roleIds.some(missing)
  const automatic = () => effort() === "standard" && roleIds.every((role) => !choices[role])
  function submit() {
    if (props.disabled || stale()) return
    const models: CodeSelection = {}
    if (props.effortAvailable && effort() !== "standard") models.effort = effort()
    for (const role of roleIds) if (choices[role]) models[role] = choices[role]
    props.start(models)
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
      <button type="button" class="button" disabled={props.disabled || stale()} onClick={submit}>Запустить исправление</button>
    </>
  )
}

/** Shows the server's frozen IDs, including roles that were left on automatic selection. */
export function PinnedModels(props: { models: NonNullable<CodeExecution["models"]> }) {
  return (
    <div class="code-sessions">
      <h4>Закреплённые модели</h4>
      <dl>
        <For each={roleIds}>{(role) => <><dt>{roles[role].title}</dt><dd><code>{props.models[role]}</code></dd></>}</For>
      </dl>
    </div>
  )
}

/** A recorded model step is evidence of activity, not approval of the patch. */
function sessionLabel(receipt: CodeExecution, session: CodeSession) {
  if (receipt.status === "running" && receipt.phase === roles[session.role].phase) return "В работе"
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
          <summary>{roles[session().role].title} · {sessionLabel(props.receipt, session())}</summary>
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
