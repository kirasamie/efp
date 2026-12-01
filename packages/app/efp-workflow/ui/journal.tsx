import { For } from "solid-js"
import type { WorkflowEvent } from "../model/contract"

/** Displays the workflow journal in event sequence order. */
export function Journal(props: {
  events: readonly WorkflowEvent[]
  selected?: number
  onInspect: (event: WorkflowEvent) => void
}) {
  return (
    <section id="journal" class="journal" aria-labelledby="journal-title">
      <div class="section-heading">
        <div>
          <h2 id="journal-title">Журнал событий</h2>
          <p>Переходы, ошибки и решения выбранного запуска.</p>
        </div>
        <span class="journal-count">{props.events.length}</span>
      </div>
      <div class="events">
        <For each={props.events} fallback={<p class="empty">Запусти сценарий или пройди первый шаг.</p>}>
          {(event) => (
            <button
              class="event-row"
              classList={{
                "event-failed": event.type === "stage.failed",
                "event-warning": event.type === "stage.timeout",
              }}
              aria-pressed={event.sequence === props.selected}
              onClick={() => props.onInspect(event)}
              title="Открыть JSON события"
            >
              <span class="event-index">{String(event.sequence).padStart(2, "0")}</span>
              <span class="event-type">{event.type}</span>
              <span>{event.message}</span>
            </button>
          )}
        </For>
      </div>
    </section>
  )
}
