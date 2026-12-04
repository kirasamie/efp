import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import { Effect, ManagedRuntime, Result } from "effect"
import { Show, createEffect, createSignal, onCleanup } from "solid-js"
import { GitStartError, gitStartHttpLayer, readGitRun } from "../model/git-start-client"
import { WorkflowLink } from "./navigation"
import { CodeExecutionPanel } from "./code-execution-panel"
import { eventsHref, historyHref, reportHref } from "./route"
import { workflowRunStatus } from "./run-labels"
import "./git-start-panel.css"

const clock = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" })

/** Formats the recorded acceptance time in the user's local time zone. */
function acceptedAt(createdAt: number) {
  const date = new Date(createdAt)
  return Number.isFinite(date.getTime()) ? clock.format(date) : "Время неизвестно"
}

/** Displays the persisted task, Git revision, and current status of an addressed Workflow run. */
export function LivePipeline(props: { runId: string }) {
  const runtime = ManagedRuntime.make(gitStartHttpLayer)
  const [reload, setReload] = createSignal(0)
  const [result, setResult] = createSignal<Result.Result<WorkflowRun, GitStartError>>()
  const run = () => {
    const current = result()
    return current && Result.isSuccess(current) ? current.success : undefined
  }
  const failure = () => {
    const current = result()
    return current && Result.isFailure(current) ? current.failure : undefined
  }

  onCleanup(() => void runtime.dispose())
  createEffect(() => {
    reload()
    const request = readGitRun(props.runId)
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    setResult(undefined)
    void runtime.runPromise(Effect.result(request), { signal: controller.signal }).then(
      (loaded) => {
        if (!controller.signal.aborted) setResult(loaded)
      },
      () => {
        if (!controller.signal.aborted) setResult(Result.fail(new GitStartError({ code: "service-unavailable" })))
      },
    )
  })

  return (
    <section class="git-start" aria-labelledby="live-pipeline-title" aria-busy={!result()}>
      <div class="section-heading">
        <h2 id="live-pipeline-title">Пайплайн запуска</h2>
        <button class="button" type="button" disabled={!result()} onClick={() => setReload((count) => count + 1)}>
          {failure() ? "Повторить запрос" : "Обновить запуск"}
        </button>
      </div>
      <Show when={!result()}>
        <p class="git-start-status" role="status">Загрузка запуска…</p>
      </Show>
      <Show when={failure()}>
        {(error) => (
          <p class="error-notice" role="alert">
            {error().code === "run-not-found"
              ? "Запуск не найден."
              : "Не удалось загрузить запуск. Проверь локальный Workflow-сервис и повтори запрос."}
          </p>
        )}
      </Show>
      <Show when={run()}>
        {(current) => (
          <>
            <dl class="git-start-context">
              <dt>Задание</dt>
              <dd class="git-start-task-copy">{current().task}</dd>
              <dt>Состояние</dt>
              <dd>{workflowRunStatus(current().status)}</dd>
              <dt>Ветка запуска</dt>
              <dd>{current().branch ?? "Отсоединённый HEAD"}</dd>
              <dt>Исходный SHA</dt>
              <dd><code>{current().baseRevision}</code></dd>
              <dt>Принят</dt>
              <dd>{acceptedAt(current().createdAt)}</dd>
            </dl>
            <Show when={current().runId} keyed>
              {(runId) => <CodeExecutionPanel runId={runId} canStart={current().status === "accepted"} />}
            </Show>
            <nav class="toolbar-actions" aria-label="Страницы запуска">
              <WorkflowLink class="button" href={historyHref(current().runId)}>К карточке</WorkflowLink>
              <WorkflowLink class="button" href={eventsHref(current().runId)}>Открыть журнал</WorkflowLink>
              <WorkflowLink class="button" href={reportHref(current().runId)}>Открыть отчёт</WorkflowLink>
            </nav>
          </>
        )}
      </Show>
    </section>
  )
}
