import type { ManagedRuntime } from "effect"
import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js"
import { decodeScenario, type Run, type Scenario } from "../model/contract"
import { mvpProgress, mvpTasks } from "../model/mvp-roadmap"
import { stageStatus } from "../model/projection"
import type { Workflow } from "../model/service"
import { steps } from "../model/stages"
import { AgentsReport } from "./agents-report"
import { createWorkflowController } from "./controller"
import { DebugPage } from "./debug-page"
import { GitStartPanel } from "./git-start-panel"
import { Inspector } from "./inspector"
import { MvpRoadmap } from "./mvp-roadmap"
import { WorkflowLink, useWorkflowNavigation } from "./navigation"
import { Pipeline } from "./pipeline"
import { historyHref, mvpHref, reportHref, runHref, type View } from "./route"
import { runLabel, scenarioLabels } from "./run-labels"
import { RunCatalog } from "./run-catalog"
import { RunEvents } from "./run-events"
import { RunHistory } from "./run-history"
import { RunList } from "./run-list"
import { RunResults } from "./run-results"
import { ThemeSwitch } from "./theme-switch"

const tokensFormat = new Intl.NumberFormat("ru-RU")
const mvpCompletion = mvpProgress(mvpTasks)

/** Composes the shared navigation and the active run, report, debug, or catalog view. */
export function WorkflowPage(props: {
  runtime: ManagedRuntime.ManagedRuntime<Workflow, never>
  runs: readonly Run[]
  requestedRun: string | null
  view: View
}) {
  const navigation = useWorkflowNavigation()
  const defaultRun = props.runs[0]
  const initial = props.runs.find((run) => run.runId === props.requestedRun) ?? defaultRun

  const controller = createWorkflowController(props.runtime, initial, props.runs, (runId) =>
    navigation.replace(runHref(runId, props.view)),
  )

  const state = controller.state
  const [scenario, setScenario] = createSignal<Scenario>(state.run.scenario)
  const current = () => state.run
  const realRunId = () =>
    props.view === "runs" || props.view === "events" || props.view === "report" ? props.requestedRun : null
  const agentReportHref = createMemo(() => {
    const runId = realRunId()
    return runId ? reportHref(runId) : runHref(current().runId, "agents")
  })
  const isDemoView = () =>
    props.view === "pipeline" || props.view === "agents" || props.view === "debug" || props.view === "demo-runs"
  const requested = createMemo(() => state.runs.find((run) => run.runId === props.requestedRun))
  const selected = () => steps[state.selected]
  const status = (index: number) => stageStatus(current(), index)
  const latest = createMemo(() => current().events.findLast((event) => event.stage === selected().id))
  const tokens = createMemo(() => current().events.reduce((total, event) => total + (event.tokens ?? 0), 0))

  const summary = () => (state.playing ? "Выполняется" : runLabel(current()))

  const attempt = () =>
    state.selected === current().cursor
      ? `${current().attempt} / ${selected().id === "review" ? 2 : 1}`
      : (latest()?.attempt_id.split(":").at(-1) ?? "—")

  createEffect(
    on(
      () => (isDemoView() ? props.requestedRun : undefined),
      (runId) => {
        if (runId !== undefined) controller.open(requested()?.runId ?? defaultRun.runId)
      },
    ),
  )

  /** Selects the waiting stage and moves keyboard focus to its inspector. */
  function goToDecision() {
    if (current().phase !== "waiting") return
    controller.select(current().cursor)
    document.getElementById("inspector")?.focus()
  }

  return (
    <>
      <header class="topbar">
        <div class="topbar-inner">
          <WorkflowLink class="brand" href={runHref(current().runId)}>
            <span class="brand-mark" aria-hidden="true">
              E
            </span>{" "}
            EFP <span class="brand-divider"></span>
            <span class="brand-area">Workflow</span>
          </WorkflowLink>
          <nav class="topnav" aria-label="Навигация">
            <WorkflowLink href={runHref(current().runId)} aria-current={props.view === "pipeline" ? "page" : undefined}>
              Пайплайн
            </WorkflowLink>
            <WorkflowLink href={historyHref()} aria-current={props.view === "runs" ? "page" : undefined}>
              История запусков
            </WorkflowLink>
            <WorkflowLink
              href={runHref(current().runId, "debug")}
              aria-current={props.view === "debug" ? "page" : undefined}
            >
              Демо-журнал
            </WorkflowLink>
            <WorkflowLink
              href={agentReportHref()}
              aria-current={props.view === "agents" || props.view === "report" ? "page" : undefined}
            >
              {realRunId() ? "Агенты и результаты" : "Демо-отчёт"}
            </WorkflowLink>
            <WorkflowLink href={mvpHref()} aria-current={props.view === "mvp" ? "page" : undefined}>
              До MVP · {mvpCompletion.percent}%
            </WorkflowLink>
          </nav>
          <div class="topbar-controls">
            <Show when={isDemoView()}>
              <span class="environment" title="События, токены и поставка сгенерированы для демонстрации">
                <i></i> Демо-данные
              </span>
            </Show>
            <ThemeSwitch />
          </div>
        </div>
      </header>
      <main id="workflow-content" class="workspace" tabindex="-1">
        <Show when={props.view === "mvp"}>
          <MvpRoadmap tasks={mvpTasks} />
        </Show>
        <Show when={props.view === "pipeline"}>
          <GitStartPanel />
        </Show>
        <Show when={isDemoView() && props.requestedRun && !requested()}>
          <p class="error-notice" role="status">
            Запуск по ссылке отсутствует в этой вкладке. Открыт первый доступный запуск.
          </p>
        </Show>
        <Show when={props.view === "pipeline" || props.view === "agents"}>
          <section class="overview" aria-labelledby="page-title">
            <div>
              <div class="breadcrumb">
                Сервис сопровождения <span aria-hidden="true">/</span> {current().taskId}
              </div>
              <h1 id="page-title">Показать остаток средств в клиенте</h1>
              <p>
                {scenarioLabels[current().scenario]} <span aria-hidden="true">·</span> {current().runId.slice(0, 8)}
              </p>
            </div>
            <div class="toolbar">
              <label class="scenario-label" for="scenario">
                Сценарий нового запуска
              </label>
              <div class="toolbar-actions">
                <select
                  id="scenario"
                  value={scenario()}
                  disabled={state.busy}
                  onChange={(event) => setScenario(decodeScenario(event.currentTarget.value))}
                >
                  <For each={Object.entries(scenarioLabels)}>
                    {([id, label]) => <option value={id}>{label}</option>}
                  </For>
                </select>
                <button class="button" disabled={state.busy} onClick={() => controller.start(scenario())}>
                  Новый запуск
                </button>
              </div>
            </div>
          </section>
          <RunList runs={state.runs} selected={current().runId} playing={state.playing} view={props.view} />
        </Show>
        <Show when={isDemoView() && state.failed}>
          <p class="error-notice" role="alert">
            Команда не выполнена. Открой запуск снова или создай новый.
          </p>
        </Show>
        <Show when={props.view === "pipeline"}>
          <section class="stats" aria-label="Сводка запуска">
            <div class="stat">
              <span class="stat-label">Состояние</span>
              <strong role="status">{summary()}</strong>
              <Show when={current().phase === "ready"}>
                <button class="jump" onClick={controller.toggle} disabled={state.busy && !state.playing}>
                  {state.playing ? "Пауза" : current().events.length ? "Продолжить" : "Запустить"}
                </button>
              </Show>
              <Show when={current().phase === "stopped"}>
                <button
                  class="jump"
                  onClick={() => {
                    void controller.send("resume").then(goToDecision)
                  }}
                  disabled={state.busy}
                >
                  Продолжить с решения
                </button>
              </Show>
              <Show when={current().phase === "blocked"}>
                <small>Исправь причину и создай новый запуск.</small>
              </Show>
              <Show when={current().phase === "waiting"}>
                <button class="jump" onClick={goToDecision}>
                  Перейти к решению →
                </button>
              </Show>
            </div>
            <div class="stat">
              <span class="stat-label">Этапы</span>
              <strong>
                {current().cursor} из {steps.length}
              </strong>
              <div class="progress-track" aria-hidden="true">
                <div style={{ width: `${(current().cursor / steps.length) * 100}%` }} />
              </div>
            </div>
            <div class="stat">
              <span class="stat-label">Токены · симуляция</span>
              <strong>{tokensFormat.format(tokens())}</strong>
              <Show when={current().events.some((event) => event.type === "stage.timeout")}>
                <small>Одна попытка без данных</small>
              </Show>
            </div>
            <div class="stat revision-stat">
              <span class="stat-label">Ревизия develop</span>
              <strong title={current().revision ?? undefined}>{current().revision?.slice(0, 8) ?? "Ожидается"}</strong>
            </div>
          </section>
          <div class="control-room">
            <Pipeline
              selected={state.selected}
              onSelect={controller.select}
              status={status}
              nextDisabled={current().phase !== "ready" || state.playing || state.busy}
              onNext={() => controller.send("advance")}
            />
            <Inspector
              step={selected()}
              status={status(state.selected)}
              event={latest()}
              attempt={attempt()}
              revision={current().revision}
              busy={state.busy}
              onDecision={controller.send}
            />
          </div>
        </Show>
        <Show when={props.view === "agents"}>
          <AgentsReport run={current()} runs={state.runs} />
        </Show>
        <Show when={props.view === "debug"}>
          <DebugPage run={current()} />
        </Show>
        <Show when={props.view === "runs"}>
          <RunHistory requestedRun={props.requestedRun} />
        </Show>
        <Show when={props.view === "events"}>
          <Show
            when={props.requestedRun}
            keyed
            fallback={
              <p class="error-notice" role="alert">
                Укажи ID запуска.
              </p>
            }
          >
            {(runId) => <RunEvents runId={runId} />}
          </Show>
        </Show>
        <Show when={props.view === "demo-runs"}>
          <RunCatalog runs={state.runs} selected={current().runId} />
        </Show>
        <Show when={props.view === "report"}>
          <Show
            when={props.requestedRun}
            keyed
            fallback={
              <p class="error-notice" role="alert">
                Укажи ID запуска.
              </p>
            }
          >
            {(runId) => <RunResults runId={runId} />}
          </Show>
        </Show>
        <Show when={isDemoView()}>
          <p class="sr-only" aria-live="polite">
            {current().events.at(-1)?.message}
          </p>
        </Show>
      </main>
    </>
  )
}
