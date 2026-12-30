import type { WorkflowRun, WorkflowRunClarification, WorkflowRunEvent, WorkflowRunReport } from "@opencode/schema/efp-workflow"
import { showToast, toaster } from "@opencode/ui/toast"
import { Effect, ManagedRuntime, Result } from "effect"
import { For, Show, batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { canPrepareRetry, type CodeExecution } from "../model/code-execution-client"
import { GitStartClient, gitStartHttpLayer, readGitClarification, readGitReport, readGitRun } from "../model/git-start-client"
import { CodeExecutionPanel, CodeRepair, executionFailure } from "./code-execution-panel"
import { PublicationPanel } from "./github-pr-panel"
import { HumanReviewPanel } from "./human-review-panel"
import { VerificationPanel } from "./verification-panel"
import { codeStatus, liveStage, liveStageGroups, liveStageStates, pipelineTaskTitle, type LiveStageId, type StageState } from "./live-stages"
import { WorkflowLink, useWorkflowNavigation } from "./navigation"
import { historyHref, retryHref, runHref } from "./route"
import { RunClarification } from "./run-clarification"
import { workflowRunStatus } from "./run-labels"
import { clarificationNotice, executionFailureStage } from "./workflow-notices"
import "./live-pipeline.css"

const clock = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" })
const number = new Intl.NumberFormat("ru-RU")
const labels: Record<StageState, string> = {
  pending: "Нет данных", active: "В работе", paused: "На паузе", proposed: "Правка предложена", passed: "Подтверждён",
  waiting: "Ждёт решения", failed: "Ошибка", stopped: "Остановлен", "changes-requested": "На доработку",
}

/** Reads independent evidence sources without hiding the Git run when one source fails. */
function pipelineSnapshot(runId: string) {
  return Effect.all({
    run: readGitRun(runId),
    clarification: readGitClarification(runId),
    report: readGitReport(runId),
    events: Effect.flatMap(GitStartClient, (client) => client.events(runId, { limit: 100 })),
  }, { mode: "result", concurrency: "unbounded" })
}

/** Presents real Workflow evidence in Gitflow lanes and a stage inspector. */
export function LivePipeline(props: { runId?: string }) {
  const navigation = useWorkflowNavigation()
  const runtime = ManagedRuntime.make(gitStartHttpLayer)
  const [refresh, setRefresh] = createSignal(0)
  const [evidenceRefresh, setEvidenceRefresh] = createSignal(0)
  const [receiptRefresh, refreshReceipt] = createSignal(0)

  // A report may have recorded a PR check. Re-read only local evidence on return, never poll GitHub.
  createEffect(on(() => navigation.route().view, (view, previous) => {
    if (previous && view === "pipeline") refreshReceipt((value) => value + 1)
  }))
  const [runDetails, setRunDetails] = createSignal<WorkflowRun>()
  const [clarification, setClarification] = createSignal<WorkflowRunClarification>()
  const run = createMemo(() => {
    const current = runDetails()
    return current && { ...current, status: clarification()?.status ?? current.status }
  })
  const [report, setReport] = createSignal<WorkflowRunReport>()
  const [events, setEvents] = createSignal<readonly WorkflowRunEvent[]>([])
  const [execution, setExecution] = createSignal<CodeExecution>()
  const [failedExecutionStage, setFailedExecutionStage] = createSignal<LiveStageId>()
  const reviewable = () => {
    const receipt = execution()
    return receipt?.status === "succeeded" && receipt.review === "accepted" ? receipt : undefined
  }
  const [view, setView] = createSignal<"idle" | "loading" | "ready" | "partial" | "missing" | "failure">("idle")
  const [selection, select] = createSignal<LiveStageId>(props.runId ? "code" : "intake")
  const stage = () => liveStage(selection())
  const title = createMemo(() => pipelineTaskTitle(run()?.task ?? "Пайплайн Workflow"))
  const states = createMemo(() => liveStageStates(run(), execution(), events()))
  const verified = () => Object.values(states()).filter((status) => status === "passed").length
  const total = liveStageGroups.reduce((count, group) => count + group.stages.length, 0)
  let inspector: HTMLElement | undefined
  const notices = new Set<number>()
  const seenQuestions = new Set<string>()

  /** Opens the stage that produced the notice and puts keyboard focus on its details. */
  function openStage(id: LiveStageId) {
    navigation.navigate(runHref(props.runId))
    select(id)
    inspector?.focus()
  }

  /** Applies a sequenced checkpoint and announces each newly observed question once. */
  function acceptClarification(next: WorkflowRunClarification) {
    const previous = clarification()
    if (previous && previous.asOfSequence >= next.asOfSequence) return
    setClarification(next)
    if (!previous?.checkpoint?.answer && next.checkpoint?.answer) setRefresh((value) => value + 1)
    const openQuestion = next.checkpoint && !next.checkpoint.answer ? next.checkpoint.checkpointId : undefined
    if (!previous && next.status === "awaiting-input") select("analysis")
    if (openQuestion && !seenQuestions.has(openQuestion) && clarificationNotice(previous?.status, next.status)) {
      notices.add(showToast({
        title: "Нужно твоё решение",
        description: "Запуск ждёт ответа на уточнение.",
        actions: [{ label: "Открыть решение", onClick: () => openStage("analysis") }],
      }))
    }
    if (openQuestion) seenQuestions.add(openQuestion)
  }

  /** Prefers a recorded execution outcome over the run's intake status. */
  function summary() {
    const receipt = execution()

    if (receipt?.publication && receipt.humanReview?.decision === "accept") {
      const pr = "PR №" + receipt.publication.pullNumber

      if (receipt.publication.snapshot.merged && states().pr === "passed") return pr + " · проверки пройдены до слияния"

      if (states().pr === "passed") return pr + " · проверки пройдены"

      if (states().pr === "active") return pr + " · идут проверки"

      if (states().pr === "failed") return pr + " · нужна проверка"

      return pr + " · нет подтверждения"
    }
    if (receipt?.humanReview?.decision === "accept") return "Правка принята вручную"
    if (receipt?.humanReview?.decision === "request-changes") return "Правка возвращена на доработку"
    if (receipt?.verification?.status === "failed") return "Проверки не пройдены"
    if (receipt?.verification?.status === "running") return "Идут проверки"
    if (receipt?.audit?.status === "running") return "Идёт итоговое ревью"
    if (receipt?.audit?.status === "rejected") return "Ревьюер запросил доработку"
    if (receipt?.audit?.status === "failed") return "Итоговое ревью не завершено"
    if (receipt?.profile === "opencode-v2" && receipt.verification?.status === "passed" && !receipt.audit)
      return "Правка ждёт итогового ревью"
    if (receipt?.status === "succeeded" && receipt.diff)
      return receipt.verification?.status === "passed" ? "Правка ждёт ручного ревью" : "Правка ждёт проверки"
    if (receipt?.status === "succeeded") return receipt.review === "accepted" ? "Правка принята AI-ревью" : "Diff подготовлен"
    if (receipt?.status === "running" || receipt?.status === "paused") return codeStatus(receipt)
    if (receipt?.failure === "interrupted") return "Подготовка правки прервана"
    if (receipt?.status === "failed" && receipt.failure !== "unsupported-task") return "Ошибка исполнения"
    const info = run()
    return info ? workflowRunStatus(info.status) : "Запуск не выбран"
  }

  onCleanup(() => {
    for (const notice of notices) toaster.dismiss(notice)
    void runtime.dispose()
  })
  createEffect(() => {
    refresh()
    evidenceRefresh()
    const runId = props.runId
    if (!runId) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    onCleanup(() => {
      controller.abort()
      clearTimeout(timer)
    })

    /** Polls only the selected run while the run tabs stay open. */
    function scheduleStatusRead() {
      if (!runId || controller.signal.aborted) return
      timer = setTimeout(async () => {
        try {
          const current = await runtime.runPromise(readGitClarification(runId), { signal: controller.signal })
          if (!controller.signal.aborted) acceptClarification(current)
        } catch {
          // Keep the last known state. The user can retry a full refresh on demand.
        } finally {
          scheduleStatusRead()
        }
      }, 5_000)
    }

    setView("loading")
    void runtime.runPromise(pipelineSnapshot(runId), { signal: controller.signal }).then(
      (snapshot) => {
        if (controller.signal.aborted) return
        if (Result.isFailure(snapshot.run)) {
          setView(snapshot.run.failure.code === "run-not-found" ? "missing" : "failure")
          return
        }
        batch(() => {
          if (Result.isSuccess(snapshot.clarification)) acceptClarification(snapshot.clarification.success)
          if (Result.isSuccess(snapshot.run)) setRunDetails(snapshot.run.success)
        })
        if (Result.isSuccess(snapshot.report)) setReport(snapshot.report.success)
        if (Result.isSuccess(snapshot.events)) setEvents(snapshot.events.success.items)
        setView(Result.isSuccess(snapshot.report) && Result.isSuccess(snapshot.events) ? "ready" : "partial")
      },
      () => {
        if (!controller.signal.aborted) setView("failure")
      },
    ).finally(scheduleStatusRead)
  })

  /** Re-reads the journal and token counts on receipt transitions without restarting execution. */
  function receive(next: CodeExecution) {
    const previous = execution()

    if (previous?.publication && (!next.publication || previous.publication.snapshot.checkedAt > next.publication.snapshot.checkedAt)) return
    if (previous?.humanReview && !next.humanReview) return
    if (previous?.verification && !next.verification) return
    if (previous?.audit && (!next.audit || (previous.audit.status !== "running" && next.audit.status === "running"))) return
    if ((previous?.verification?.status === "passed" || previous?.verification?.status === "failed") &&
      next.verification?.status === "running") return

    if (!previous && next.publication && selection() === "code") select("pr")
    setExecution(next)
    const failedStage = next.failure === "interrupted" ? undefined : executionFailureStage(previous, next)
    if (previous?.status === "running" && next.failure === "interrupted") {
      notices.add(showToast({
        title: "Подготовка правки прервана",
        actions: [{ label: "Открыть разработку", onClick: () => openStage("code") }],
      }))
    }
    if (failedStage) setFailedExecutionStage(failedStage)
    if (failedStage) {
      notices.add(showToast({
        variant: "error",
        title: "Ошибка на этапе «" + liveStage(failedStage).title + "»",
        description: "Подробности доступны в пайплайне.",
        actions: [{ label: "Открыть этап", onClick: () => openStage(failedStage) }],
      }))
    }
    if (previous?.verification?.status === "running" && next.verification?.status === "failed") {
      notices.add(showToast({
        variant: "error", title: "Тестирование завершилось ошибкой",
        description: "Открой результат команды на этапе тестирования.",
        actions: [{ label: "Открыть этап", onClick: () => openStage("tests") }],
      }))
    }
    if (previous?.status === "running" && reviewable()?.diff && !next.humanReview) {
      notices.add(showToast({
        title: "Правка подготовлена",
        description: "Проверь изменения перед приёмкой.",
        actions: [{ label: "Открыть проверки", onClick: () => openStage("tests") }],
      }))
    }
    if (previous?.verification?.status === "running" && next.verification?.status === "passed" && !next.humanReview && !next.audit) {
      const needsAudit = next.profile === "opencode-v2"
      notices.add(showToast({
        title: needsAudit ? "Правка ждёт итогового ревью" : "Правка ждёт ручного ревью",
        description: needsAudit ? "Проверки пройдены. Итоговое ревью запускается отдельно." : "Diff готов к просмотру.",
        actions: [{ label: "Открыть ревью", onClick: () => openStage("review") }],
      }))
    }
    if (previous?.audit?.status === "running" && next.audit && next.audit.status !== "running" && !next.humanReview) {
      notices.add(showToast({
        title: summary(),
        actions: [{ label: "Открыть ревью", onClick: () => openStage("review") }],
      }))
    }
    if ((previous?.status !== next.status || previous?.phase !== next.phase ||
      previous?.completedSteps !== next.completedSteps || previous?.audit?.status !== next.audit?.status ||
      previous?.verification?.status !== next.verification?.status) && next.status !== "pending")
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
        <div class="pipeline-task">
          <div class="breadcrumb">Сервис сопровождения</div>
          <h1 id="live-pipeline-title">{title()}</h1>
          <Show when={run()?.task && run()?.task !== title()}>
            <details class="pipeline-task-source">
              <summary>Задание целиком</summary>
              <p>{run()?.task}</p>
            </details>
          </Show>
          <Show when={run()} fallback={<p>Создай задачу выше или выбери сохранённый запуск из истории.</p>}>
            {(current) => <p>Запуск <code>{current().runId.slice(0, 8)}</code> · {clock.format(current().createdAt)}</p>}
          </Show>
          <Show when={run()?.retryOf}>
            {(parent) => <WorkflowLink href={runHref(parent())}>Предыдущая попытка</WorkflowLink>}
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
                  <button type="button" class="stage-card" aria-controls="workflow-stage-inspector" aria-pressed={selection() === item.id} onClick={() => select(item.id)}>
                    <span class={`badge ${states()[item.id]}`}>{labels[states()[item.id]]}</span>
                    <span class="stage-title">{item.title}</span>
                    <span class="stage-role">{item.role}</span>
                  </button>
                )}</For>
              </section>
            )}</For>
          </div>
        </section>
        <aside ref={inspector} id="workflow-stage-inspector" class="inspector" aria-label="Инспектор этапа" tabindex="-1">
          <div class="inspector-heading">
            <small>{stage().role}</small>
            <h2>{stage().title}</h2>
            <span class={`badge ${states()[selection()]}`}>{labels[states()[selection()]]}</span>
          </div>
          <div class="inspector-body">
            <p>{stage().detail}</p>
            <Show when={selection() !== "code" && selection() === failedExecutionStage()}>
              <p class="error-notice">{executionFailure(execution()?.failure)}</p>
            </Show>
            <Show when={selection() === "intake" && run()}>
              {(current) => <dl>
                <dt>Ветка</dt><dd>{current().branch ?? "Отсоединённый HEAD"}</dd>
                <dt>Исходный SHA</dt><dd><code>{current().baseRevision}</code></dd>
              </dl>}
            </Show>
            <Show when={selection() === "pr" && props.runId} keyed>
              {(id) => <PublicationPanel
                runId={id}
                accepted={view() === "ready" && run()?.runId === id && run()?.status === "accepted"}
                receipt={execution()}
                onReceipt={receive}
              />}
            </Show>
            <Show when={states()[selection()] === "pending" && selection() !== "pr" && selection() !== "code" && selection() !== "analysis"}>
              <p class="pipeline-inspector-empty">Подтверждённого результата пока нет.</p>
            </Show>
            <Show when={run()?.runId} keyed>
              {(runId) => <div hidden={selection() !== "analysis"}>
                <RunClarification runId={runId} snapshot={clarification()} onSnapshot={acceptClarification} />
              </div>}
            </Show>
            <Show when={run()?.runId} keyed>
              {(runId) => <div hidden={selection() !== "code"}>
                <CodeExecutionPanel runId={runId} evidence={execution()} canStart={run()?.status === "accepted"} refresh={refresh() + receiptRefresh()} onReceipt={receive} />
              </div>}
            </Show>
            <Show when={props.runId}>
              {(runId) => <Show when={reviewable()}>
                {(receipt) => <div hidden={selection() !== "review"}>
                  <HumanReviewPanel active={run()?.status === "accepted"} runId={runId()} receipt={receipt()} onReceipt={receive} />
                </div>}
              </Show>}
            </Show>
            <Show when={props.runId}>
              {(runId) => <Show when={reviewable()}>
                {(receipt) => <div hidden={selection() !== "tests"}>
                  <VerificationPanel runId={runId()} receipt={receipt()} canStart={run()?.status === "accepted" && !receipt().humanReview} onReceipt={receive} />
                </div>}
              </Show>}
            </Show>
            <Show when={!clarification()?.checkpoint && run()}>{(parent) => (
              <Show when={execution()}>{(current) => (
                <div hidden={!["code", "tests", "review"].includes(selection())}>
                  <CodeRepair parent={parent()} receipt={current()} />
                </div>
              )}</Show>
            )}</Show>
            <Show when={props.runId}>
              {(runId) => <nav class="toolbar-actions live-pipeline-links" aria-label="Данные запуска">
                <WorkflowLink class="button" href={historyHref(runId())}>Карточка</WorkflowLink>
                <Show when={canPrepareRetry(execution()) && ["analysis", "code", "review"].includes(selection())}>
                  <WorkflowLink class="button" href={retryHref(runId())}>Подготовить новую попытку</WorkflowLink>
                </Show>
              </nav>}
            </Show>
          </div>
        </aside>
      </div>
    </section>
  )
}
