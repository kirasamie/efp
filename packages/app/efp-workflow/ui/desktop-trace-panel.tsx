import {
  EfpWorkflowTraceCommand,
  type EfpSessionTraceEvent,
  type EfpWorkflowTraceSnapshot,
} from "@opencode/schema/efp-session-trace"
import { Effect, Option, Result, Schema } from "effect"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import type { GitStartError } from "../model/git-start-client"
import { DesktopTraceClient, desktopTraceHttpLayer, type DesktopTraceCommand } from "../model/desktop-trace-client"
import { WorkflowLink } from "./navigation"
import { eventsHref } from "./route"
import "./desktop-trace-panel.css"

const decodeCommand = Schema.decodeUnknownOption(EfpWorkflowTraceCommand, { onExcessProperty: "error" })
const clock = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" })
const number = new Intl.NumberFormat("ru-RU")

const bindings = {
  "awaiting-message": "Ожидает указанное сообщение",
  active: "Привязка активна",
  finishing: "Ожидает завершения запущенных процессов",
  closed: "Трасса закрыта",
} satisfies Record<NonNullable<EfpWorkflowTraceSnapshot["binding"]>["status"], string>

const events = {
  input: { label: "Сообщение принято", badge: "pending" },
  "scope.changed": { label: "Область сессии изменилась", badge: "pending" },
  "step.started": { label: "Шаг начат", badge: "pending" },
  "step.succeeded": { label: "Шаг завершён", badge: "passed" },
  "step.failed": { label: "Ошибка шага", badge: "failed" },
  "tool.started": { label: "Инструмент запущен", badge: "pending" },
  "tool.succeeded": { label: "Инструмент завершён", badge: "passed" },
  "tool.failed": { label: "Ошибка инструмента", badge: "failed" },
  "process.started": { label: "Команда запущена", badge: "pending" },
  "process.succeeded": { label: "Команда завершена", badge: "passed" },
  "process.failed": { label: "Ошибка команды", badge: "failed" },
  "execution.succeeded": { label: "Выполнение завершено", badge: "passed" },
  "execution.failed": { label: "Ошибка выполнения", badge: "failed" },
  "execution.interrupted": { label: "Выполнение прервано", badge: "failed" },
} satisfies Record<EfpSessionTraceEvent["kind"], { label: string; badge: string }>

const testLabels = {
  "process.started": "Тест запущен",
  "process.succeeded": "Тест пройден",
  "process.failed": "Ошибка теста",
} as const

/** Presents the native outcome and labels explicitly classified test processes. */
export function desktopEventPresentation(event: EfpSessionTraceEvent) {
  const descriptor = events[event.kind]
  return "category" in event && event.category === "test"
    ? { ...descriptor, label: testLabels[event.kind] }
    : descriptor
}

/** Displays approved operation fields without commands, arguments or process output. */
export function DesktopOperationFields(props: { event: EfpSessionTraceEvent; details?: boolean }) {
  const operation = () => ("operationId" in props.event ? props.event.operationId : undefined)
  const tool = () => (props.event.kind === "tool.started" ? props.event.toolName : undefined)
  const exitCode = () => ("exitCode" in props.event ? props.event.exitCode : undefined)
  return (
    <Show
      when={props.details}
      fallback={
        <Show when={operation()}>
          {(id) => (
            <span class="event-role">
              <Show when={tool()}>
                {(name) => (
                  <>
                    <code>{name()}</code> ·{" "}
                  </>
                )}
              </Show>
              <code>{id()}</code>
              <Show when={exitCode() !== undefined}> · Код выхода {exitCode()}</Show>
            </span>
          )}
        </Show>
      }
    >
      <Show when={operation()}>
        {(id) => (
          <div>
            <dt>ID операции</dt>
            <dd>
              <code>{id()}</code>
            </dd>
          </div>
        )}
      </Show>
      <Show when={tool()}>
        {(name) => (
          <div>
            <dt>Инструмент</dt>
            <dd>
              <code>{name()}</code>
            </dd>
          </div>
        )}
      </Show>
      <Show when={exitCode() !== undefined}>
        <div>
          <dt>Код выхода</dt>
          <dd>{exitCode()}</dd>
        </div>
      </Show>
    </Show>
  )
}

/** Reports expected local trace failures without exposing a source URL or internal details. */
function traceFailure(code: GitStartError["code"]) {
  switch (code) {
    case "invalid-input":
      return "Проверь идентификаторы сессии и сообщения."
    case "invalid-transition":
      return "Это действие недоступно для текущей привязки."
    case "trace-unconfigured":
      return "В Workflow не настроен источник трассы OpenCode Desktop."
    case "trace-source-unavailable":
      return "Локальный OpenCode Desktop недоступен. Проверь, что он запущен."
    case "trace-scope-mismatch":
      return "Сессия OpenCode Desktop относится к другому рабочему каталогу."
    default:
      return "Не удалось получить трассу. Проверь локальный сервис и попробуй снова."
  }
}

/** Formats the allowlisted event timestamp without displaying raw payloads. */
function eventTime(value: number) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? clock.format(date) : "Время неизвестно"
}

/** Displays and imports one manually bound message trace, scoped to the current Workflow run. */
export function DesktopTracePanel(props: { runId: string }) {
  const [snapshot, setSnapshot] = createSignal<EfpWorkflowTraceSnapshot>()
  const [sessionId, setSessionId] = createSignal("")
  const [messageId, setMessageId] = createSignal("")
  const [pending, setPending] = createSignal(false)
  const [error, setError] = createSignal<GitStartError["code"]>()
  const reads = new AbortController()
  let disposed = false

  const bindCommand = () =>
    Option.getOrUndefined(
      decodeCommand({ action: "bind", sessionId: sessionId().trim(), messageId: messageId().trim() }),
    )
  onMount(() => void perform())
  onCleanup(() => {
    disposed = true
    reads.abort()
  })

  /** Cancels reads on unmount and lets an explicit command finish without updating a stale view. */
  async function perform(command?: DesktopTraceCommand) {
    if (disposed || pending()) return
    setPending(true)
    setError(undefined)
    const program = Effect.flatMap(DesktopTraceClient, (client) =>
      command ? client.command(props.runId, command) : client.read(props.runId),
    ).pipe(Effect.result, Effect.provide(desktopTraceHttpLayer))
    try {
      const result = await Effect.runPromise(program, command ? undefined : { signal: reads.signal })
      if (disposed) return
      if (Result.isFailure(result)) setError(result.failure.code)
      else {
        const binding = result.success.binding
        if (binding?.status === "awaiting-message" && (!snapshot()?.binding || command?.action === "bind")) {
          setSessionId(binding.sessionId)
          setMessageId(binding.messageId)
        }
        setSnapshot(result.success)
      }
    } catch {
      if (!disposed) setError("service-unavailable")
    } finally {
      if (!disposed) setPending(false)
    }
  }

  return (
    <section class="report-panel desktop-trace-panel" aria-labelledby="desktop-trace-heading">
      <div class="section-heading">
        <h2 id="desktop-trace-heading">Трасса OpenCode Desktop</h2>
        <WorkflowLink class="button" href={eventsHref(props.runId)}>
          Открыть журнал событий
        </WorkflowLink>
      </div>
      <p class="report-note">
        Относится к связанной сессии OpenCode Desktop. Импорт читает сохранённые события выбранного сообщения.
      </p>
      <Show when={pending()}>
        <p class="report-note" role="status">
          Обрабатываем запрос…
        </p>
      </Show>
      <Show when={error()}>
        {(code) => (
          <p class="error-notice" role="alert">
            {traceFailure(code())}
          </p>
        )}
      </Show>
      <Show
        when={snapshot()}
        fallback={
          <Show when={!pending() && error()}>
            <button type="button" class="button desktop-trace-refresh" onClick={() => void perform()}>
              Повторить чтение
            </button>
          </Show>
        }
      >
        {(loaded) => (
          <>
            <Show when={loaded().binding}>
              {(binding) => (
                <>
                  <dl class="run-results-meta">
                    <div>
                      <dt>Состояние привязки</dt>
                      <dd role="status">{bindings[binding().status]}</dd>
                    </div>
                    <div>
                      <dt>Сессия</dt>
                      <dd>
                        <code>{binding().sessionId}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Сообщение</dt>
                      <dd>
                        <code>{binding().messageId}</code>
                      </dd>
                    </div>
                  </dl>
                  <Show when={binding().status !== "closed"}>
                    <button
                      type="button"
                      class="button desktop-trace-refresh"
                      disabled={pending()}
                      onClick={() => void perform({ action: "sync" })}
                    >
                      Импортировать события
                    </button>
                  </Show>
                </>
              )}
            </Show>
            <Show when={!loaded().binding || loaded().binding?.status === "awaiting-message"}>
              <form
                class="desktop-trace-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  const binding = bindCommand()
                  if (binding) void perform(binding)
                }}
              >
                <label>
                  ID сессии
                  <input
                    required
                    maxlength={128}
                    value={sessionId()}
                    disabled={pending()}
                    onInput={(event) => setSessionId(event.currentTarget.value)}
                  />
                </label>
                <label>
                  ID сообщения
                  <input
                    required
                    maxlength={128}
                    value={messageId()}
                    disabled={pending()}
                    onInput={(event) => setMessageId(event.currentTarget.value)}
                  />
                </label>
                <button type="submit" class="button" disabled={pending() || !bindCommand()}>
                  {loaded().binding ? "Исправить привязку" : "Связать трассу"}
                </button>
              </form>
            </Show>
          </>
        )}
      </Show>
      <Show when={snapshot()?.binding}>
        <ul class="desktop-trace-events">
          <For each={snapshot()?.events} fallback={<li>Событий пока нет.</li>}>
            {(event) => (
              <li>
                <div>
                  <span class={`badge ${desktopEventPresentation(event).badge}`}>
                    {desktopEventPresentation(event).label}
                  </span>
                  <time>{eventTime(event.occurredAt)}</time>
                </div>
                <DesktopOperationFields event={event} />
                <Show when={event.kind === "step.started" ? event : undefined}>
                  {(step) => (
                    <p>
                      {step().agentId} ·{" "}
                      <code>
                        {step().providerId} / {step().modelId}
                      </code>
                    </p>
                  )}
                </Show>
                <Show when={event.kind === "step.succeeded" || event.kind === "step.failed" ? event.usage : undefined}>
                  {(usage) => (
                    <p>
                      Токены: вход {number.format(usage().inputTokens)}, выход {number.format(usage().outputTokens)}
                    </p>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}
