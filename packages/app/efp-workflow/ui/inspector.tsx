import { Show } from "solid-js"
import type { Command, Status, WorkflowEvent } from "../model/contract"
import type { Step } from "../model/stages"
import { Badge } from "./pipeline"

/** Shows the selected stage's evidence and any pending decision controls. */
export function Inspector(props: {
  step: Step
  status: Status
  event: WorkflowEvent | undefined
  attempt: string
  revision: string | null
  busy: boolean
  onDecision: (command: Command) => void
}) {
  const analysis = () => props.step.id === "analysis"

  return (
    <aside id="inspector" class="inspector" aria-labelledby="inspector-title" tabindex="-1">
      <div class="inspector-heading">
        <small>Детали этапа</small>
        <h2 id="inspector-title">{props.step.title}</h2>
        <Badge status={props.status} />
      </div>
      <div class="inspector-body">
        <p>{props.step.description}</p>
        <dl>
          <dt>Ответственный</dt>
          <dd>{props.step.role}</dd>
          <dt>Попытка</dt>
          <dd>{props.attempt}</dd>
          <dt>Токены</dt>
          <dd>{props.event?.tokens ?? "Нет данных"}</dd>
          <Show when={props.event?.revision}>
            <dt>SHA события</dt>
            <dd title={props.event?.revision ?? undefined}>{props.event?.revision?.slice(0, 8)}</dd>
          </Show>
        </dl>
        <Show when={props.event}>
          {(event) => (
            <div class="artifact-block">
              <h3>Последнее событие</h3>
              <p>{event().message}</p>
              <Show when={event().evidence}>
                {(evidence) => (
                  <>
                    <h3>Доказательство · пример</h3>
                    <p class="artifact">{evidence()}</p>
                  </>
                )}
              </Show>
            </div>
          )}
        </Show>
        <Show when={props.status === "waiting"}>
          <div class="decision">
            <h3>{analysis() ? "Уточнение" : "Согласование выпуска"}</h3>
            <p>
              {analysis()
                ? "Как показать баланс, который провайдер не раскрывает?"
                : `Продвинуть SHA ${props.revision?.slice(0, 8)} в main?`}
            </p>
            <div class="decision-actions">
              <button class="button primary" disabled={props.busy} onClick={() => props.onDecision("approve")}>
                {analysis() ? "Показать «Данные недоступны»" : "Одобрить выпуск"}
              </button>
              <button class="button" disabled={props.busy} onClick={() => props.onDecision("stop")}>
                Остановить
              </button>
            </div>
          </div>
        </Show>
      </div>
    </aside>
  )
}
