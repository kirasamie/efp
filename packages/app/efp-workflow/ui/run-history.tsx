import type { WorkflowRun, WorkflowRunPage } from "@opencode/schema/efp-workflow"
import { Effect, ManagedRuntime, Result } from "effect"
import { For, Match, Show, Switch, batch, createEffect, createSignal, onCleanup } from "solid-js"
import { GitStartError, gitStartHttpLayer, listGitRuns, readGitRun } from "../model/git-start-client"
import { WorkflowLink } from "./navigation"
import { eventsHref, historyHref, reportHref, runHref } from "./route"
import { RunClarification } from "./run-clarification"
import { CodeExecutionPanel } from "./code-execution-panel"
import { workflowRunStatus } from "./run-labels"
import "./run-catalog.css"

const pageSize = 20
const formatter = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" })

type HistoryData =
  | { readonly kind: "page"; readonly page: WorkflowRunPage }
  | { readonly kind: "run"; readonly run: WorkflowRun }

type HistoryState =
  | { readonly stage: "loading" }
  | { readonly stage: "loaded"; readonly data: HistoryData }
  | { readonly stage: "failed"; readonly error: GitStartError }

/** Formats the server's acceptance timestamp in the browser's time zone. */
function acceptedAt(createdAt: number) {
  const date = new Date(createdAt)

  return Number.isFinite(date.getTime()) ? formatter.format(date) : "Время неизвестно"
}

/** Shows the server's persisted runs or the run addressed by the current URL. */
export function RunHistory(props: { requestedRun: string | null; selectionView?: "events" | "report" }) {
  const runtime = ManagedRuntime.make(gitStartHttpLayer)
  const [draft, setDraft] = createSignal("")
  const [search, setSearch] = createSignal("")
  const [cursors, setCursors] = createSignal<readonly (string | undefined)[]>([undefined])
  const [retry, setRetry] = createSignal(0)
  const [state, setState] = createSignal<HistoryState>({ stage: "loading" })
  const [clarificationStatus, setClarificationStatus] = createSignal<Pick<WorkflowRun, "runId" | "status">>()
  const data = () => {
    const current = state()

    return current.stage === "loaded" ? current.data : undefined
  }
  const page = () => {
    const current = data()

    return current?.kind === "page" ? current.page : undefined
  }
  const run = () => {
    const current = data()

    return current?.kind === "run" ? current.run : undefined
  }
  const failure = () => {
    const current = state()

    return current.stage === "failed" ? current.error : undefined
  }
  const selectionTitle = () => props.selectionView === "events" ? "Журнал" : "Отчёт"
  const title = () => props.requestedRun !== null
    ? "Карточка запуска"
    : props.selectionView ? selectionTitle() : "История запусков"

  /** Uses the latest clarification read to keep the addressed card's status in sync. */
  function detailStatus(item: WorkflowRun) {
    const snapshot = clarificationStatus()
    return workflowRunStatus(snapshot?.runId === item.runId ? snapshot.status : item.status)
  }

  onCleanup(() => void runtime.dispose())
  createEffect(() => {
    retry()
    const runId = props.requestedRun
    const request =
      runId === null
        ? listGitRuns({ limit: pageSize, query: search(), cursor: cursors().at(-1) }).pipe(
            Effect.map((page): HistoryData => ({ kind: "page", page })),
          )
        : readGitRun(runId).pipe(Effect.map((run): HistoryData => ({ kind: "run", run })))
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    batch(() => {
      setClarificationStatus(undefined)
      setState({ stage: "loading" })
    })

    void runtime.runPromise(Effect.result(request), { signal: controller.signal }).then(
      (result) => {
        if (controller.signal.aborted) return

        if (Result.isSuccess(result)) setState({ stage: "loaded", data: result.success })
        else setState({ stage: "failed", error: result.failure })
      },
      () => {
        if (controller.signal.aborted) return

        setState({ stage: "failed", error: new GitStartError({ code: "service-unavailable" }) })
      },
    )
  })

  /** Commits the search and resets cursors that belong to the previous query. */
  function applySearch() {
    batch(() => {
      setSearch(draft().trim())
      setCursors([undefined])
    })
  }

  /** Moves forward only when the server supplies another page cursor. */
  function nextPage() {
    const cursor = page()?.nextCursor

    if (cursor) setCursors((stack) => [...stack, cursor])
  }

  return (
    <>
      <section class="overview" aria-labelledby="history-title">
        <div>
          <div class="breadcrumb">Сервис сопровождения</div>
          <h1 id="history-title">{title()}</h1>
          <Show when={props.selectionView && props.requestedRun === null}>
            <p>Выбери запуск.</p>
          </Show>
        </div>
        <Show when={props.requestedRun !== null}>
          <WorkflowLink class="button" href={historyHref()}>
            К истории
          </WorkflowLink>
        </Show>
      </section>
      <section class="catalog" aria-label="Запуски с Git" aria-busy={state().stage === "loading"}>
        <Show when={props.requestedRun === null}>
          <form
            class="catalog-filters"
            onSubmit={(event) => {
              event.preventDefault()
              applySearch()
            }}
          >
            <label>
              Поиск
              <input
                type="search"
                placeholder="Задание, ветка, SHA или ID запуска"
                maxlength={160}
                value={draft()}
                onInput={(event) => setDraft(event.currentTarget.value)}
              />
            </label>
            <button type="submit" class="button">
              Найти
            </button>
          </form>
        </Show>
        <Show when={state().stage === "loading"}>
          <p class="empty" role="status">
            Загрузка…
          </p>
        </Show>
        <Show when={failure()}>
          {(error) => (
            <div class="catalog-filters">
              <p role="alert">
                <Switch fallback="Не удалось загрузить данные. Проверь локальный workflow-сервис и повтори попытку.">
                  <Match when={error().code === "run-not-found"}>Запуск не найден.</Match>
                  <Match when={error().code === "invalid-input"}>
                    Сервис отклонил параметры поиска. Уточни запрос.
                  </Match>
                </Switch>
              </p>
              <Show when={error().code !== "run-not-found"}>
                <button class="button" onClick={() => setRetry((value) => value + 1)}>
                  Повторить запрос
                </button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={page()}>
          {(result) => (
            <Show
              when={result().items.length}
              fallback={<p class="empty">{search() ? "По этому запросу запусков нет." : "Запусков пока нет."}</p>}
            >
              <ul class="catalog-list">
                <For each={result().items}>
                  {(item) => (
                    <li class="catalog-row history-row">
                      <WorkflowLink
                        class="catalog-run-link"
                        href={props.selectionView ? runHref(item.runId, props.selectionView) : historyHref(item.runId)}
                      >
                        <strong class="history-task">{item.task}</strong>
                        <small>{item.runId}</small>
                      </WorkflowLink>
                      <span class="run-phase">{workflowRunStatus(item.status)}</span>
                      <span class="history-meta" title={item.baseRevision}>
                        {item.branch ?? "Отсоединённый HEAD"} · {item.baseRevision.slice(0, 8)}
                      </span>
                      <span class="history-meta">{acceptedAt(item.createdAt)}</span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          )}
        </Show>
        <Show when={props.requestedRun === null}>
          <div class="catalog-footer">
            <span role="status">Страница {cursors().length}</span>
            <nav aria-label="Страницы истории">
              <button
                class="button"
                disabled={cursors().length === 1}
                onClick={() => setCursors((stack) => stack.slice(0, -1))}
              >
                Назад
              </button>
              <button class="button" disabled={!page()?.nextCursor} onClick={nextPage}>
                Дальше
              </button>
            </nav>
          </div>
        </Show>
        <Show when={run()}>
          {(item) => (
            <div class="history-detail">
              <span class="run-phase">{detailStatus(item())}</span>
              <dl class="git-start-context">
                <dt>ID запуска</dt>
                <dd>
                  <code>{item().runId}</code>
                </dd>
                <dt>Задание</dt>
                <dd class="git-start-task-copy">{item().task}</dd>
                <dt>Репозиторий</dt>
                <dd>{item().repoId}</dd>
                <dt>Ветка</dt>
                <dd>{item().branch ?? "Отсоединённый HEAD"}</dd>
                <dt>Исходный SHA</dt>
                <dd>
                  <code>{item().baseRevision}</code>
                </dd>
                <dt>Принят</dt>
                <dd>{acceptedAt(item().createdAt)}</dd>
              </dl>
              <Show when={item().runId} keyed>
                {(runId) => <CodeExecutionPanel runId={runId} canStart={item().status === "accepted"} />}
              </Show>
              <Show when={item().runId} keyed>
                {(runId) => (
                  <RunClarification runId={runId} onStatus={(status) => setClarificationStatus({ runId, status })} />
                )}
              </Show>
              <WorkflowLink class="button" href={runHref(item().runId)}>
                Открыть пайплайн
              </WorkflowLink>
              <WorkflowLink class="button" href={eventsHref(item().runId)}>
                Открыть журнал
              </WorkflowLink>
              <WorkflowLink class="button" href={reportHref(item().runId)}>
                Открыть отчёт
              </WorkflowLink>
            </div>
          )}
        </Show>
      </section>
    </>
  )
}
