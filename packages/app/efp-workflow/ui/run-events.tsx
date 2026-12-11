import type { EfpSessionTraceEvent } from "@opencode/schema/efp-session-trace"
import type { WorkflowRunEvent } from "@opencode/schema/efp-workflow"
import { For, Show } from "solid-js"
import type { GitStartError } from "../model/git-start-client"
import { desktopEventPresentation, DesktopOperationFields } from "./desktop-trace-panel"
import { WorkflowLink } from "./navigation"
import { historyHref, reportHref } from "./route"
import { createRunEventsController, isCommandOutcomeUnknown } from "./run-events-controller"
import { workflowRunStatus } from "./run-labels"
import "./debug-page.css"

const clock = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "medium" })

const number = new Intl.NumberFormat("ru-RU")
const actionLabels = {
  stop: "Остановить запуск",
  resume: "Возобновить запуск",
}

type AgentEvent = NonNullable<WorkflowRunEvent["agent"]>

const agentRoles: Readonly<Record<string, string>> = {
  decision: "Decision",
  researcher: "Researcher",
  developer: "Developer",
  reviewer: "Reviewer",
}
const agentStatuses = {
  started: "Запущен",
  succeeded: "Завершён",
  failed: "Ошибка",
  interrupted: "Прерван",
} satisfies Record<AgentEvent["status"], string>

/** Names operator decisions without exposing the review comment in the journal. */
function eventLabel(type: WorkflowRunEvent["type"]) {
  if (type === "run.review.accepted") return "Правка принята вручную"
  if (type === "run.review.changes-requested") return "Правка возвращена на доработку"
  return type
}

/** Applies the journal's failure treatment to Workflow and imported Desktop events. */
function isFailedEvent(event: WorkflowRunEvent) {
  const desktop = event.desktop?.kind
  return (
    String(event.type) === "stage.failed" ||
    event.agent?.status === "failed" ||
    event.agent?.status === "interrupted" ||
    desktop === "step.failed" ||
    desktop === "execution.failed" ||
    desktop === "execution.interrupted" ||
    desktop === "tool.failed" ||
    desktop === "process.failed"
  )
}

/** Reads the exact counters only from a Desktop step that reports usage. */
function desktopUsage(event: EfpSessionTraceEvent) {
  return event.kind === "step.succeeded" || event.kind === "step.failed" ? event.usage : undefined
}

/** Reads the model assignment only from the precise start event. */
function desktopStarted(event: EfpSessionTraceEvent) {
  return event.kind === "step.started" ? event : undefined
}

/** Shows the origin, outcome and any measured fields in the Workflow event row. */
function DesktopEventLabel(props: { event: EfpSessionTraceEvent }) {
  return (
    <>
      <span class="event-role">OpenCode · {desktopEventPresentation(props.event).label}</span>
      <DesktopOperationFields event={props.event} />
      <Show when={desktopStarted(props.event)}>
        {(step) => (
          <code>
            {step().providerId} / {step().modelId}
          </code>
        )}
      </Show>
      <Show when={desktopUsage(props.event)}>
        {(usage) => (
          <span class="event-role">
            Токены: {number.format(usage().inputTokens)} вход · {number.format(usage().outputTokens)} выход
          </span>
        )}
      </Show>
    </>
  )
}

/** Formats timestamps in the browser's locale and time zone. */
function eventTime(value: number) {
  const date = new Date(value)

  return Number.isFinite(date.getTime()) ? clock.format(date) : "Время неизвестно"
}

/** Explains a rejected action without guessing how the server changed the run. */
function failureMessage(code: GitStartError["code"]) {
  if (code === "run-not-found") return "Запуск не найден."
  if (code === "sequence-changed") return "Журнал уже изменился. Обнови данные перед следующей командой."
  if (code === "invalid-transition") return "Действие недоступно в текущем состоянии. Обнови журнал."
  if (isCommandOutcomeUnknown(code))
    return "Не удалось подтвердить результат команды. Повтори команду, чтобы сверить результат."

  return "Сервис отклонил команду. Обнови журнал и проверь состояние запуска."
}

/** Shows the persisted state and event history of a workflow run. */
export function RunEvents(props: { runId: string }) {
  const {
    state,
    snapshot,
    error,
    selected,
    selectSequence,
    receipt,
    pending,
    commandBusy,
    commandError,
    requiresRefresh,
    action,
    pageNumber,
    refresh,
    previousPage,
    nextPage,
    submitCommand,
  } = createRunEventsController(props.runId)

  return (
    <>
      <section class="overview" aria-labelledby="run-events-title">
        <div>
          <div class="breadcrumb">Сервис сопровождения</div>
          <h1 id="run-events-title">Журнал</h1>
          <p class="history-meta">
            <code>{props.runId}</code>
          </p>
        </div>
        <div class="toolbar-actions">
          <WorkflowLink class="button" href={historyHref(props.runId)}>
            К карточке
          </WorkflowLink>
          <WorkflowLink class="button" href={reportHref(props.runId)}>
            Открыть отчёт
          </WorkflowLink>
          <button class="button" disabled={commandBusy() || state().tag === "loading"} onClick={refresh}>
            Обновить журнал
          </button>
        </div>
      </section>
      <Show when={state().tag === "loading"}>
        <p role="status" class="empty">
          Читаем журнал…
        </p>
      </Show>
      <Show when={error()}>
        {(failure) => (
          <p role="alert" class="error-notice">
            {failure().code === "run-not-found" ? "Запуск не найден." : "Не удалось загрузить журнал. Обнови данные."}
          </p>
        )}
      </Show>
      <Show when={snapshot()}>
        {(current) => (
          <section class="git-start" aria-labelledby="run-events-status">
            <div class="section-heading">
              <div>
                <h2 id="run-events-status">Состояние запуска</h2>
                <p role="status">{workflowRunStatus(current().run.status)}</p>
              </div>
              <Show when={action()}>
                {(mode) => (
                  <button
                    class="button"
                    disabled={commandBusy() || requiresRefresh()}
                    onClick={() => void submitCommand()}
                  >
                    {commandBusy()
                      ? "Отправляем…"
                      : pending()
                        ? mode() === "stop"
                          ? "Повторить остановку"
                          : "Повторить возобновление"
                        : actionLabels[mode()]}
                  </button>
                )}
              </Show>
            </div>
            <Show when={current().run.status === "awaiting-input"}>
              <WorkflowLink class="button" href={historyHref(props.runId)}>
                Ответить на уточнение
              </WorkflowLink>
            </Show>
            <Show when={current().events.nextAfter !== null && !pending()}>
              <p class="git-start-status">Перейди к последней странице журнала, чтобы изменить состояние запуска.</p>
            </Show>
          </section>
        )}
      </Show>
      <Show when={commandError()}>
        {(failure) => (
          <p role="alert" class="error-notice">
            {failureMessage(failure().code)}
          </p>
        )}
      </Show>
      <Show when={receipt()}>
        {(accepted) => (
          <p class="git-start-status" role="status">
            Команда записана в журнал как событие №{accepted().event.sequence}.
            <Show when={!snapshot()}> Состояние после команды: {workflowRunStatus(accepted().run.status)}.</Show>
          </p>
        )}
      </Show>
      <div class="debug-layout">
        <section class="journal" aria-labelledby="run-events-list">
          <div class="section-heading">
            <h2 id="run-events-list">События</h2>
            <span class="journal-count">Страница {pageNumber()}</span>
          </div>
          <Show when={snapshot()}>
            {(current) => (
              <div class="events">
                <For each={current().events.items} fallback={<p class="empty">На этой странице событий нет.</p>}>
                  {(event) => (
                    <button
                      class="event-row"
                      classList={{ "event-failed": isFailedEvent(event) }}
                      aria-pressed={event.sequence === selected()?.sequence}
                      onClick={() => selectSequence(event.sequence)}
                    >
                      <span class="event-index">#{event.sequence}</span>
                      <span class="event-type">
                        <Show
                          when={event.desktop}
                          fallback={
                            <Show when={event.agent} fallback={eventLabel(event.type)}>
                              {(agent) => (
                                <>
                                  <span class="event-role">
                                    {agentRoles[agent().role] ?? agent().role} · {agentStatuses[agent().status]}
                                  </span>
                                  <code>
                                    {agent().providerId} / {agent().modelId}
                                  </code>
                                </>
                              )}
                            </Show>
                          }
                        >
                          {(desktop) => <DesktopEventLabel event={desktop()} />}
                        </Show>
                      </span>
                      <span>{eventTime(event.desktop?.occurredAt ?? event.occurredAt)}</span>
                    </button>
                  )}
                </For>
              </div>
            )}
          </Show>
          <nav class="catalog-footer" aria-label="Страницы журнала">
            <button class="button" disabled={pageNumber() === 1 || commandBusy()} onClick={previousPage}>
              Назад
            </button>
            <button class="button" disabled={snapshot()?.events.nextAfter == null || commandBusy()} onClick={nextPage}>
              Дальше
            </button>
          </nav>
        </section>
        <section class="debug-event" aria-labelledby="run-event-json">
          <div class="section-heading">
            <h2 id="run-event-json">JSON события</h2>
            <Show when={selected()}>
              {(event) => (
                <small>
                  Workflow #{event().sequence} · {event().type}
                </small>
              )}
            </Show>
          </div>
          <Show when={selected()} fallback={<p class="empty">Выбери событие в журнале.</p>}>
            {(event) => (
              <>
                <Show when={event().agent}>
                  {(agent) => (
                    <dl class="event-agent-details">
                      <div>
                        <dt>Роль</dt>
                        <dd>{agentRoles[agent().role] ?? agent().role}</dd>
                      </div>
                      <div>
                        <dt>Статус</dt>
                        <dd classList={{ "event-agent-danger": isFailedEvent(event()) }}>
                          {agentStatuses[agent().status]}
                        </dd>
                      </div>
                      <div>
                        <dt>Модель</dt>
                        <dd>
                          <code>
                            {agent().providerId} / {agent().modelId}
                          </code>
                        </dd>
                      </div>
                    </dl>
                  )}
                </Show>
                <Show when={event().desktop}>
                  {(desktop) => (
                    <dl class="event-agent-details">
                      <div>
                        <dt>Источник</dt>
                        <dd>OpenCode Desktop</dd>
                      </div>
                      <div>
                        <dt>Статус</dt>
                        <dd classList={{ "event-agent-danger": isFailedEvent(event()) }}>
                          {desktopEventPresentation(desktop()).label}
                        </dd>
                      </div>
                      <div>
                        <dt>Номер события в сессии OpenCode</dt>
                        <dd>#{desktop().sequence}</dd>
                      </div>
                      <div>
                        <dt>Время события OpenCode</dt>
                        <dd>{eventTime(desktop().occurredAt)}</dd>
                      </div>
                      <DesktopOperationFields event={desktop()} details />
                      <Show when={desktopStarted(desktop())}>
                        {(step) => (
                          <div>
                            <dt>Агент и модель</dt>
                            <dd>
                              {step().agentId} ·{" "}
                              <code>
                                {step().providerId} / {step().modelId}
                              </code>
                            </dd>
                          </div>
                        )}
                      </Show>
                      <Show when={desktopUsage(desktop())}>
                        {(usage) => (
                          <div>
                            <dt>Измеренные токены</dt>
                            <dd>
                              {number.format(usage().inputTokens)} вход · {number.format(usage().outputTokens)} выход
                            </dd>
                          </div>
                        )}
                      </Show>
                    </dl>
                  )}
                </Show>
                <pre tabindex="0">{JSON.stringify(event(), null, 2)}</pre>
              </>
            )}
          </Show>
        </section>
      </div>
    </>
  )
}
