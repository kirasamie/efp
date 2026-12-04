import type { WorkflowRun, WorkflowRunEvent, WorkflowRunReport } from "@opencode/schema/efp-workflow"
import { Effect, ManagedRuntime, Result } from "effect"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import type { CodeExecution } from "../model/code-execution-client"
import { GitStartClient, gitStartHttpLayer, readGitReport, readGitRun } from "../model/git-start-client"
import { CodeExecutionPanel } from "./code-execution-panel"
import { codePhaseLabel, liveStage, liveStageGroups, liveStageStates, type LiveStageId, type StageState } from "./live-stages"
import { WorkflowLink } from "./navigation"
import { eventsHref, historyHref, reportHref } from "./route"
import { workflowRunStatus } from "./run-labels"
import "./live-pipeline.css"

const clock = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" })
const number = new Intl.NumberFormat("ru-RU")
const labels: Record<StageState, string> = {
  pending: "Нет данных", active: "В работе", proposed: "Правка предложена", passed: "Подтверждён",
  waiting: "Нужно уточнение", failed: "Ошибка", stopped: "Остановлен",
}

/** Reads independent evidence sources without hiding the Git run when one source fails. */
function pipelineSnapshot(runId: string) {
  return Effect.all({
    run: readGitRun(runId),
    report: readGitReport(runId),
    events: Effect.flatMap(GitStartClient, (client) => client.events(runId, { limit: 100 })),
  }, { mode: "result", concurrency: "unbounded" })
}

/** Presents real Workflow evidence in Gitflow lanes and a stage inspector. */
export function LivePipeline(props: { runId?: string }) {
  const runtime = ManagedRuntime.make(gitStartHttpLayer)
  const [refresh, setRefresh] = createSignal(0)
  const [evidenceRefresh, setEvidenceRefresh] = createSignal(0)
  const [run, setRun] = createSignal<WorkflowRun>()
  const [report, setReport] = createSignal<WorkflowRunReport>()
  const [events, setEvents] = createSignal<readonly WorkflowRunEvent[]>([])
  const [execution, setExecution] = createSignal<CodeExecution>()
  const [view, setView] = createSignal<"idle" | "loading" | "ready" | "partial" | "missing" | "failure">("idle")
  const [selection, select] = createSignal<LiveStageId>(props.runId ? "code" : "intake")
  const stage = () => liveStage(selection())
  const states = createMemo(() => liveStageStates(run(), execution(), events()))
  const verified = () => Object.values(states()).filter((status) => status === "passed").length
  const total = liveStageGroups.reduce((count, group) => count + group.stages.length, 0)

  /** Prefers a recorded execution outcome over the run's intake status. */
  function summary() {
    const receipt = execution()
    if (receipt?.status === "succeeded") return receipt.review === "accepted" ? "Правка принята AI-ревью" : "Diff подготовлен"
    if (receipt?.status === "running") return codePhaseLabel(receipt.phase)
    if (receipt?.status === "failed" && receipt.failure !== "unsupported-task") return "Ошибка исполнения"
    const info = run()
    return info ? workflowRunStatus(info.status) : "Запуск не выбран"
  }

  onCleanup(() => void runtime.dispose())
  createEffect(() => {
    refresh()
    evidenceRefresh()
    const runId = props.runId
    if (!runId) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    setView("loading")
    void runtime.runPromise(pipelineSnapshot(runId), { signal: controller.signal }).then(
      (snapshot) => {
        if (controller.signal.aborted) return
        if (Result.isFailure(snapshot.run)) {
          setView(snapshot.run.failure.code === "run-not-found" ? "missing" : "failure")
          return
        }
        setRun(snapshot.run.success)
        if (Result.isSuccess(snapshot.report)) setReport(snapshot.report.success)
        if (Result.isSuccess(snapshot.events)) setEvents(snapshot.events.success.items)
        setView(Result.isSuccess(snapshot.report) && Result.isSuccess(snapshot.events) ? "ready" : "partial")
      },
      () => {
        if (!controller.signal.aborted) setView("failure")
      },
    )
  })

  /** Re-reads the journal and token counts on receipt transitions without restarting execution. */
  function receive(next: CodeExecution) {
    const previous = execution()
    setExecution(next)
    if ((previous?.status !== next.status || previous?.phase !== next.phase) && next.status !== "pending")
      setEvidenceRefresh((value) => value + 1)
  }

  /** Displays unknown usage separately from a recorded zero. */
  function tokenCount() {
    const count = report()?.usage.knownTokens
    return count == null ? "Нет данных" : number.format(count)
  }

  return (
    <section class="live-pipeline" aria-labelledby="live-pipeline-title" aria-busy={view() === "loading"}>
      <div class="overview">
        <div>
          <div class="breadcrumb">Сервис сопровождения</div>
          <h1 id="live-pipeline-title">{run()?.task ?? "Пайплайн Workflow"}</h1>
          <Show when={run()} fallback={<p>Создай задачу выше или выбери сохранённый запуск из истории.</p>}>
            {(current) => <p>Запуск <code>{current().runId.slice(0, 8)}</code> · {clock.format(current().createdAt)}</p>}
          </Show>
        </div>
        <div class="toolbar-actions">
          <WorkflowLink class="button" href={historyHref(props.runId)}>История запусков</WorkflowLink>
          <Show when={props.runId}>
            <button type="button" class="button" disabled={view() === "loading"} onClick={() => setRefresh((value) => value + 1)}>
              Обновить запуск
            </button>
          </Show>
        </div>
      </div>
      <Show when={view() === "failure" || view() === "missing" || view() === "partial"}>
        <p class="error-notice" role="status">
          {view() === "missing" ? "Запуск не найден." : view() === "partial"
            ? "Часть журнала или отчёта сейчас недоступна."
            : "Не удалось обновить запуск. Проверь локальный Workflow-сервис."}
        </p>
      </Show>
      <section class="stats" aria-label="Сводка запуска">
        <div class="stat"><span class="stat-label">Состояние</span><strong role="status">{summary()}</strong></div>
        <div class="stat">
          <span class="stat-label">Подтверждённые этапы</span>
          <strong>{verified()} из {total}</strong>
          <div class="progress-track" aria-hidden="true"><div style={{ width: `${verified() / total * 100}%` }} /></div>
        </div>
        <div class="stat"><span class="stat-label">Измеренные токены</span><strong>{tokenCount()}</strong></div>
        <div class="stat revision-stat">
          <span class="stat-label">Исходная ревизия</span>
          <strong title={run()?.baseRevision}>{run()?.baseRevision.slice(0, 8) ?? "Нет данных"}</strong>
        </div>
      </section>
      <div class="control-room">
        <section class="stage-area" aria-label="Этапы Gitflow">
          <div class="section-heading">
            <div>
              <h2>Этапы Gitflow</h2>
              <p>{execution()?.branch ?? run()?.branch ?? "Ветка запуска"} → develop → main</p>
            </div>
          </div>
          <div class="lanes">
            <For each={liveStageGroups}>{(lane) => (
              <section class="lane">
                <h3 class="lane-title">{lane.title}</h3>
                <For each={lane.stages}>{(item) => (
                  <button type="button" class="stage-card" aria-pressed={selection() === item.id} onClick={() => select(item.id)}>
                    <span class={`badge ${states()[item.id]}`}>{labels[states()[item.id]]}</span>
                    <span class="stage-title">{item.title}</span>
                    <span class="stage-role">{item.role}</span>
                  </button>
                )}</For>
              </section>
            )}</For>
          </div>
        </section>
        <aside class="inspector" aria-label="Инспектор этапа">
          <div class="inspector-heading">
            <small>{stage().role}</small>
            <h2>{stage().title}</h2>
            <span class={`badge ${states()[selection()]}`}>{labels[states()[selection()]]}</span>
          </div>
          <div class="inspector-body">
            <p>{stage().detail}</p>
            <Show when={selection() === "intake" && run()}>
              {(current) => <dl>
                <dt>Ветка</dt><dd>{current().branch ?? "Отсоединённый HEAD"}</dd>
                <dt>Исходный SHA</dt><dd><code>{current().baseRevision}</code></dd>
              </dl>}
            </Show>
            <Show when={states()[selection()] === "pending" && selection() !== "code"}>
              <p class="pipeline-inspector-empty">Подтверждённого результата пока нет.</p>
            </Show>
            <Show when={run()?.runId} keyed>
              {(runId) => <div hidden={selection() !== "code"}>
                <CodeExecutionPanel runId={runId} canStart={run()?.status === "accepted"} refresh={refresh()} onReceipt={receive} />
              </div>}
            </Show>
            <Show when={props.runId}>
              {(runId) => <nav class="toolbar-actions live-pipeline-links" aria-label="Данные запуска">
                <WorkflowLink class="button" href={historyHref(runId())}>Карточка</WorkflowLink>
                <WorkflowLink class="button" href={eventsHref(runId())}>Журнал</WorkflowLink>
                <WorkflowLink class="button" href={reportHref(runId())}>Отчёт</WorkflowLink>
              </nav>}
            </Show>
          </div>
        </aside>
      </div>
    </section>
  )
}
