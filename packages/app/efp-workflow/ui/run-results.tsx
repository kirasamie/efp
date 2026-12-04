import type { WorkflowRunReport } from "@opencode/schema/efp-workflow"
import { Effect, ManagedRuntime, Result } from "effect"
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js"
import { GitStartError, gitStartHttpLayer, readGitReport } from "../model/git-start-client"
import { DesktopTracePanel } from "./desktop-trace-panel"
import { GithubPrPanel } from "./github-pr-panel"
import { WorkflowLink } from "./navigation"
import { ProviderAttempts } from "./provider-attempts"
import { ResearchRun } from "./research-run"
import { eventsHref, historyHref } from "./route"
import { workflowRunStatus } from "./run-labels"
import "./run-results.css"

const number = new Intl.NumberFormat("ru-RU")
const clock = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" })
const outcomes: Record<WorkflowRunReport["outcome"], string> = { unverified: "Не подтверждён" }
const criterionBadges = {
  passed: { style: "passed", label: "Пройден" },
  failed: { style: "failed", label: "Ошибка" },
  unknown: { style: "pending", label: "Не проверен" },
} as const

/** Formats null as an absent measurement and preserves a recorded zero. */
function tokens(value: number | null) {
  return value === null ? "Нет измерений" : number.format(value)
}

/** Formats the admission event time in the browser's locale and time zone. */
function admittedAt(value: number) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? clock.format(date) : "Время неизвестно"
}

/** Loads the report for the selected run and cancels reads when the view changes. */
export function RunResults(props: { runId: string }) {
  const runtime = ManagedRuntime.make(gitStartHttpLayer)
  const [reload, setReload] = createSignal(0)
  const [loading, setLoading] = createSignal(true)
  const [result, setResult] = createSignal<Result.Result<WorkflowRunReport, GitStartError>>()
  const report = () => {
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
    const request = readGitReport(props.runId)
    const controller = new AbortController()

    setLoading(true)
    onCleanup(() => controller.abort())
    void runtime
      .runPromise(Effect.result(request), { signal: controller.signal })
      .then(
        (loaded) => {
          if (!controller.signal.aborted) setResult(loaded)
        },
        () => {
          if (!controller.signal.aborted) setResult(Result.fail(new GitStartError({ code: "service-unavailable" })))
        },
      )
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
  })

  createEffect(() => {
    if (loading() || !report()?.providerAttempts.some((attempt) => attempt.status === "pending")) return
    // Refresh the saved receipt without issuing another provider request.
    const timer = setTimeout(() => setReload((count) => count + 1), 2_000)
    onCleanup(() => clearTimeout(timer))
  })

  return (
    <>
      <section class="overview" aria-labelledby="run-results-title">
        <div>
          <div class="breadcrumb">Сервис сопровождения</div>
          <h1 id="run-results-title">Отчёт</h1>
          <p class="run-results-id">
            <code>{props.runId}</code>
          </p>
        </div>
        <div class="toolbar-actions">
          <WorkflowLink class="button" href={historyHref(props.runId)}>
            К карточке
          </WorkflowLink>
          <WorkflowLink class="button" href={eventsHref(props.runId)}>
            К журналу
          </WorkflowLink>
          <button type="button" class="button" disabled={loading()} onClick={() => setReload((count) => count + 1)}>
            {failure() ? "Повторить запрос" : "Обновить отчёт"}
          </button>
        </div>
      </section>
      <Show when={loading() && !result()}>
        <p class="empty" role="status">
          Читаем отчёт…
        </p>
      </Show>
      <Show when={failure()}>
        {(error) => (
          <p class="error-notice" role="alert">
            {error().code === "run-not-found"
              ? "Запуск не найден."
              : "Не удалось загрузить отчёт. Проверь локальный workflow-сервис и повтори запрос."}
          </p>
        )}
      </Show>
      <Show when={report()}>
        {(current) => (
          <div class="report-grid">
            <section class="report-panel" aria-labelledby="run-results-evidence">
              <div class="section-heading">
                <h2 id="run-results-evidence">Доказательство принятия</h2>
              </div>
              <dl class="run-results-meta">
                <div>
                  <dt>Исходный SHA</dt>
                  <dd>
                    <code>{current().baseRevision}</code>
                  </dd>
                </div>
                <div>
                  <dt>Событие принятия</dt>
                  <dd>
                    <code>
                      {current().admission.type} #{current().admission.sequence}
                    </code>{" "}
                    · {admittedAt(current().admission.occurredAt)}
                  </dd>
                </div>
                <div>
                  <dt>Состояние</dt>
                  <dd>{workflowRunStatus(current().status)}</dd>
                </div>
                <div>
                  <dt>Последнее событие в отчёте</dt>
                  <dd>#{current().asOfSequence}</dd>
                </div>
              </dl>
            </section>
            <section class="report-panel" aria-labelledby="run-results-outcome">
              <div class="section-heading">
                <h2 id="run-results-outcome">Результат</h2>
                <span class="run-phase">{outcomes[current().outcome]}</span>
              </div>
              <Show
                when={current().criteria.length > 0}
                fallback={<p class="report-note">Критерии успеха ещё не заданы.</p>}
              >
                <ul class="criteria">
                  <For each={current().criteria}>
                    {(criterion) => (
                      <li>
                        <span>{criterion.label}</span>
                        <span class={`badge ${criterionBadges[criterion.status].style}`}>
                          {criterionBadges[criterion.status].label}
                        </span>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </section>
            <section class="report-panel run-results-activity" aria-labelledby="run-results-roles">
              <div class="section-heading">
                <h2 id="run-results-roles">Агенты и токены</h2>
              </div>
              <dl class="run-results-meta">
                <div>
                  <dt>Измеренные токены ролей</dt>
                  <dd>{tokens(current().usage.knownTokens)}</dd>
                </div>
                <Show when={current().usage.totalAttempts > 0}>
                  <div>
                    <dt>Попытки с измерениями</dt>
                    <dd>
                      {number.format(current().usage.measuredAttempts)} из{" "}
                      {number.format(current().usage.totalAttempts)}
                    </dd>
                  </div>
                </Show>
              </dl>
              <ul class="role-rows run-results-role-list">
                <For each={current().roles} fallback={<li class="report-note">Агентских попыток пока нет.</li>}>
                  {(role) => (
                    <li class="role-row">
                      <strong>{role.role}</strong>
                      <div>
                        <strong>{number.format(role.attempts)}</strong>
                        <small>Попытки</small>
                      </div>
                      <div>
                        <strong>{tokens(role.knownTokens)}</strong>
                        <small>Токены</small>
                      </div>
                    </li>
                  )}
                </For>
              </ul>
            </section>
            <Show when={props.runId} keyed>
              {(id) => (
                <details>
                  <summary class="button">Исследование темы · ручной режим <span aria-hidden="true">▾</span></summary>
                  <ResearchRun
                    runId={id}
                    status={current().runId === id ? current().status : undefined}
                    canStart={!loading() && current().runId === id && current().status === "accepted"}
                    onChanged={() => setReload((count) => count + 1)}
                  />
                </details>
              )}
            </Show>
            <Show when={props.runId} keyed>
              {(id) => <DesktopTracePanel runId={id} />}
            </Show>
            <GithubPrPanel runId={props.runId} />
            <ProviderAttempts
              runId={props.runId}
              available={!loading() && current().status === "accepted"}
              attempts={current().providerAttempts}
              runtime={runtime}
              onRecorded={() => setReload((count) => count + 1)}
            />
          </div>
        )}
      </Show>
    </>
  )
}
