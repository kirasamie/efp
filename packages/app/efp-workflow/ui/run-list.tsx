import { For } from "solid-js"
import type { Run } from "../model/contract"
import { WorkflowLink } from "./navigation"
import { runHref, type View } from "./route"
import { runLabel, scenarioLabels } from "./run-labels"

/** Shows the four most recent run links and the entry point to the full catalog. */
export function RunList(props: { runs: readonly Run[]; selected: string; playing: boolean; view: View }) {
  return (
    <section class="run-list" aria-labelledby="run-list-title">
      <div class="section-heading">
        <h2 id="run-list-title">Недавние запуски</h2>
        <WorkflowLink class="jump" href={runHref(props.selected, "demo-runs")}>
          Демо-история · {props.runs.length}
        </WorkflowLink>
      </div>
      <div class="run-cards">
        <For each={props.runs.slice(0, 4)}>
          {(run) => (
            <WorkflowLink
              href={runHref(run.runId, props.view)}
              class="run-card"
              aria-current={props.selected === run.runId ? "page" : undefined}
            >
              <span>
                <strong>{scenarioLabels[run.scenario]}</strong>
                <small>{run.runId.slice(0, 8)}</small>
              </span>
              <span class={`run-phase ${run.phase}`}>
                {props.playing && props.selected === run.runId ? "Выполняется" : runLabel(run)}
              </span>
            </WorkflowLink>
          )}
        </For>
      </div>
    </section>
  )
}
