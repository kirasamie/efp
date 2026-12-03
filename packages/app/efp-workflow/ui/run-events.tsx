import { For, Show } from "solid-js"
import type { GitStartError } from "../model/git-start-client"
import { WorkflowLink } from "./navigation"
import { historyHref, reportHref } from "./route"
import { createRunEventsController, isCommandOutcomeUnknown } from "./run-events-controller"
import { workflowRunStatus } from "./run-labels"
import "./debug-page.css"

const clock = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "medium" })

const actionLabels = {
  stop: "Остановить запуск",
  resume: "Возобновить запуск",
}

/** Identifies explicit stage failures if a future server payload includes them. */
function isFailedEvent(type: string) {
  return type === "stage.failed"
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
          <h1 id="run-events-title">Журнал запуска</h1>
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
                      classList={{ "event-failed": isFailedEvent(event.type) }}
                      aria-pressed={event.sequence === selected()?.sequence}
                      onClick={() => selectSequence(event.sequence)}
                    >
                      <span class="event-index">#{event.sequence}</span>
                      <span class="event-type">{event.type}</span>
                      <span>{eventTime(event.occurredAt)}</span>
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
                  #{event().sequence} · {event().type}
                </small>
              )}
            </Show>
          </div>
          <Show when={selected()} fallback={<p class="empty">Выбери событие в журнале.</p>}>
            {(event) => <pre tabindex="0">{JSON.stringify(event(), null, 2)}</pre>}
          </Show>
        </section>
      </div>
    </>
  )
}
