import { For, Show, createMemo, createSignal } from "solid-js"
import type { Run } from "../model/contract"
import { WorkflowLink } from "./navigation"
import { runHref } from "./route"
import { phaseLabels, runLabel, runStatus, scenarioLabels } from "./run-labels"
import "./run-catalog.css"

const pageSize = 20

const count = new Intl.NumberFormat("ru-RU")

/** Filters the demo runs and renders at most 20 summary rows per page. */
export function RunCatalog(props: { runs: readonly Run[]; selected: string }) {
  const [query, setQuery] = createSignal("")
  const [phase, setPhase] = createSignal("")
  const [page, setPage] = createSignal(0)

  const filtered = createMemo(() => {
    const term = query().trim().toLowerCase()
    const status = phase()

    return props.runs.filter(
      (run) =>
        (!status || status === runStatus(run)) &&
        (!term ||
          [run.runId, run.taskId, scenarioLabels[run.scenario]].some((value) => value.toLowerCase().includes(term))),
    )
  })

  const rows = () => filtered().slice(page() * pageSize, (page() + 1) * pageSize)

  const resultLabel = () => {
    const total = filtered().length
    const start = page() * pageSize

    return total
      ? `${count.format(start + 1)}–${count.format(Math.min(start + pageSize, total))} из ${count.format(total)}`
      : "Нет результатов"
  }

  return (
    <>
      <section class="overview" aria-labelledby="catalog-title">
        <div>
          <div class="breadcrumb">Сервис сопровождения</div>
          <h1 id="catalog-title">История демо-запусков</h1>
        </div>
        <WorkflowLink class="button" href={runHref(props.selected)}>
          К текущему запуску
        </WorkflowLink>
      </section>
      <section class="catalog" aria-label="Каталог запусков">
        <div class="catalog-filters">
          <label>
            Поиск
            <input
              type="search"
              placeholder="Номер задачи, ID или сценарий"
              value={query()}
              onInput={(event) => {
                setQuery(event.currentTarget.value)
                setPage(0)
              }}
            />
          </label>
          <label>
            Статус
            <select
              value={phase()}
              onChange={(event) => {
                setPhase(event.currentTarget.value)
                setPage(0)
              }}
            >
              <option value="">Все статусы</option>
              <For each={Object.entries(phaseLabels)}>{([value, label]) => <option value={value}>{label}</option>}</For>
            </select>
          </label>
        </div>
        <Show when={rows().length} fallback={<p class="empty">Запуски по этим фильтрам не найдены.</p>}>
          <ul class="catalog-list">
            <For each={rows()}>
              {(run) => (
                <li class="catalog-row">
                  <WorkflowLink class="catalog-run-link" href={runHref(run.runId)}>
                    <strong>{scenarioLabels[run.scenario]}</strong>
                    <small title={run.runId}>
                      {run.taskId} · {run.runId.slice(0, 8)}
                    </small>
                  </WorkflowLink>
                  <span class={`run-phase ${run.phase}`}>{runLabel(run)}</span>
                  <WorkflowLink
                    class="catalog-debug-link"
                    href={runHref(run.runId, "debug")}
                    aria-label={`Отладка запуска ${run.runId}`}
                  >
                    Журнал ↗
                  </WorkflowLink>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <div class="catalog-footer">
          <span role="status">{resultLabel()}</span>
          <nav aria-label="Страницы запусков">
            <button class="button" disabled={page() === 0} onClick={() => setPage((value) => value - 1)}>
              Назад
            </button>
            <button
              class="button"
              disabled={(page() + 1) * pageSize >= filtered().length}
              onClick={() => setPage((value) => value + 1)}
            >
              Дальше
            </button>
          </nav>
        </div>
      </section>
    </>
  )
}
