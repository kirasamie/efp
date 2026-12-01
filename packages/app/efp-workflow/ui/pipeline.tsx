import { For } from "solid-js"
import type { Status } from "../model/contract"
import { lanes, steps } from "../model/stages"

const statusLabels: Record<Status, string> = {
  pending: "В очереди",
  active: "Текущий шаг",
  passed: "Пройден",
  waiting: "Нужно решение",
  retrying: "Повтор",
  failed: "Ошибка",
  blocked: "Заблокирован",
  stopped: "Остановлен",
}

/** Presents a stage status as text and a semantic color. */
export function Badge(props: { status: Status }) {
  return <span class={`badge ${props.status}`}>{statusLabels[props.status]}</span>
}

/** Renders the ordered stage groups and exposes selection and advance controls. */
export function Pipeline(props: {
  selected: number
  nextDisabled: boolean
  onNext: () => void
  onSelect: (index: number) => void
  status: (index: number) => Status
}) {
  return (
    <section class="stage-area" aria-labelledby="pipeline-title">
      <div class="section-heading">
        <div>
          <h2 id="pipeline-title">Пайплайн</h2>
          <p>feature/add_balance_indicator → develop → main</p>
        </div>
        <button class="button" onClick={props.onNext} disabled={props.nextDisabled}>
          Следующий шаг <span aria-hidden="true">→</span>
        </button>
      </div>
      <div class="lanes">
        <For each={lanes}>
          {(lane) => (
            <section class="lane">
              <h3 class="lane-title">{lane.title}</h3>
              <For each={lane.steps}>
                {(step) => {
                  const index = steps.indexOf(step)

                  return (
                    <button
                      class="stage-card"
                      aria-pressed={props.selected === index}
                      onClick={() => props.onSelect(index)}
                    >
                      <Badge status={props.status(index)} />
                      <span class="stage-title">{step.title}</span>
                      <span class="stage-role">{step.role}</span>
                    </button>
                  )
                }}
              </For>
            </section>
          )}
        </For>
      </div>
    </section>
  )
}
