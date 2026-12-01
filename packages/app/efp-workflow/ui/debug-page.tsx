import { Show, createMemo, createSignal } from "solid-js"
import type { Run } from "../model/contract"
import { Journal } from "./journal"
import { WorkflowLink } from "./navigation"
import { runHref } from "./route"
import { runLabel, scenarioLabels } from "./run-labels"
import "./debug-page.css"

/** Shows the run journal beside the raw JSON for the selected event. */
export function DebugPage(props: { run: Run }) {
  const [selection, setSelection] = createSignal<{ runId: string; sequence: number }>()

  const selected = createMemo(
    () =>
      props.run.events.find(
        (event) => selection()?.runId === props.run.runId && event.sequence === selection()?.sequence,
      ) ??
      props.run.events.findLast((event) => event.type === "stage.failed") ??
      props.run.events.at(-1),
  )

  return (
    <>
      <section class="overview" aria-labelledby="debug-title">
        <div>
          <div class="breadcrumb">
            Сервис сопровождения <span aria-hidden="true">/</span> {props.run.taskId}
          </div>
          <h1 id="debug-title">Отладка запуска</h1>
          <p>
            {scenarioLabels[props.run.scenario]} · {runLabel(props.run)} · {props.run.runId.slice(0, 8)}
          </p>
        </div>
        <WorkflowLink class="button" href={runHref(props.run.runId)}>
          К пайплайну
        </WorkflowLink>
      </section>
      <div class="debug-layout">
        <Journal
          events={props.run.events}
          selected={selected()?.sequence}
          onInspect={(event) => setSelection({ runId: props.run.runId, sequence: event.sequence })}
        />
        <section class="debug-event" aria-labelledby="debug-event-title">
          <div class="section-heading">
            <h2 id="debug-event-title">JSON события</h2>
            <Show when={selected()}>
              {(event) => (
                <small>
                  #{event().sequence} · {event().type}
                </small>
              )}
            </Show>
          </div>
          <Show when={selected()} fallback={<p class="empty">JSON появится после первого события.</p>}>
            {(event) => <pre tabindex="0">{JSON.stringify(event(), null, 2)}</pre>}
          </Show>
        </section>
      </div>
    </>
  )
}
