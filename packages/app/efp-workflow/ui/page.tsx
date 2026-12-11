import { Show } from "solid-js"
import { mvpProgress, mvpTasks } from "../model/mvp-roadmap"
import { GitStartPanel } from "./git-start-panel"
import { LivePipeline } from "./live-pipeline"
import { MvpRoadmap } from "./mvp-roadmap"
import { WorkflowLink, useWorkflowNavigation } from "./navigation"
import { historyHref, mvpHref, runHref, type View } from "./route"
import { RunEvents } from "./run-events"
import { RunHistory } from "./run-history"
import { RunResults } from "./run-results"
import { ThemeSwitch } from "./theme-switch"

const mvpCompletion = mvpProgress(mvpTasks)

/** Renders the persisted Workflow pages and carries the selected run across navigation. */
export function WorkflowPage(props: { requestedRun: string | null; view: View }) {
  const navigation = useWorkflowNavigation()
  const selection = () => props.requestedRun || undefined

  return (
    <>
      <header class="topbar">
        <div class="topbar-inner">
          <WorkflowLink class="brand" href={runHref()}>
            <span class="brand-mark" aria-hidden="true">E</span>{" "}
            EFP <span class="brand-divider" aria-hidden="true" />
            <span class="brand-area">Workflow</span>
          </WorkflowLink>
          <nav class="topnav" aria-label="Навигация">
            <WorkflowLink href={runHref()} aria-current={!selection() && props.view === "pipeline" ? "page" : undefined}>
              Новый запуск
            </WorkflowLink>
            <WorkflowLink href={historyHref()} aria-current={props.view === "runs" ? "page" : undefined}>
              История запусков
            </WorkflowLink>
            <WorkflowLink href={mvpHref()} aria-current={props.view === "mvp" ? "page" : undefined}>
              До MVP · {mvpCompletion.percent}%
            </WorkflowLink>
          </nav>
          <div class="topbar-controls">
            <ThemeSwitch />
          </div>
        </div>
      </header>
      <main id="workflow-content" class="workspace" tabindex="-1">
        <Show when={props.view === "mvp"}>
          <MvpRoadmap tasks={mvpTasks} />
        </Show>
        <Show when={props.view === "pipeline" && !selection()}>
          <Show when={navigation.route().retryOf} keyed
            fallback={<GitStartPanel onStarted={(runId) => navigation.replace(runHref(runId))} />}>
            {(retryOf) => <GitStartPanel retryOf={retryOf} onStarted={(runId) => navigation.replace(runHref(runId))} />}
          </Show>
          <LivePipeline />
        </Show>
        <Show when={props.view !== "mvp" && selection()} keyed>
          {(runId) => (
            <>
              <nav class="toolbar-actions run-view-nav" aria-label="Разделы запуска">
                <WorkflowLink class="button" href={runHref(runId)} aria-current={props.view === "pipeline" ? "page" : undefined}>Пайплайн</WorkflowLink>
                <WorkflowLink class="button" href={runHref(runId, "events")} aria-current={props.view === "events" ? "page" : undefined}>Журнал</WorkflowLink>
                <WorkflowLink class="button" href={runHref(runId, "report")} aria-current={props.view === "report" ? "page" : undefined}>Отчёт</WorkflowLink>
              </nav>
              <div hidden={props.view !== "pipeline"}><LivePipeline runId={runId} /></div>
            </>
          )}
        </Show>
        <Show when={props.view === "runs"}>
          <RunHistory requestedRun={props.requestedRun} />
        </Show>
        <Show when={props.view === "events"}>
          <Show when={selection()} keyed fallback={<RunHistory requestedRun={null} selectionView="events" />}>
            {(runId) => <RunEvents runId={runId} />}
          </Show>
        </Show>
        <Show when={props.view === "report"}>
          <Show when={selection()} keyed fallback={<RunHistory requestedRun={null} selectionView="report" />}>
            {(runId) => <RunResults runId={runId} />}
          </Show>
        </Show>
      </main>
    </>
  )
}
