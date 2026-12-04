import type { StartWorkflow, WorkflowRepository, WorkflowRun } from "@opencode/schema/efp-workflow"
import { uuid } from "@opencode/util/uuid"
import { Effect, ManagedRuntime, Result } from "effect"
import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { GitStartError, gitStartHttpLayer, readGitRepository, startGitRun } from "../model/git-start-client"
import { WorkflowLink } from "./navigation"
import { historyHref } from "./route"
import { RoutingPreview } from "./routing-preview"
import "./git-start-panel.css"

// Keep an in-flight key through route changes without persisting the task outside the current document.
let pending: StartWorkflow | undefined

const failureMessages: Record<GitStartError["code"], string> = {
  "invalid-input": "Проверь задание и обнови данные Git.",
  "invalid-origin": "Этот адрес страницы не разрешён локальным сервисом.",
  "repo-not-available": "Укажи Git-репозиторий в настройках локального сервиса и обнови данные.",
  "head-unborn": "В репозитории пока нет первого коммита. Создай его и обнови данные Git.",
  "git-unavailable": "Локальный сервис не может запустить Git. Проверь установку Git и обнови данные.",
  "git-timeout": "Git не ответил вовремя. Повтори попытку.",
  "git-failed": "Локальный сервис не смог прочитать репозиторий. Проверь его состояние и обнови данные.",
  "revision-changed": "HEAD изменился с момента загрузки. Обнови данные Git перед запуском.",
  "request-conflict": "Этот идентификатор уже использован для другого задания. Повтори запуск.",
  "sequence-changed": "История запуска обновилась. Проверь данные Git.",
  "invalid-transition": "Сервис отклонил действие для текущего состояния запуска.",
  "run-not-found": "Не удалось найти этот запуск в истории.",
  "provider-unconfigured": "Провайдер моделей пока не настроен.",
  "provider-in-progress": "Проверка модели уже запущена.",
  "trace-unconfigured": "Подключение к OpenCode Desktop не настроено.",
  "trace-source-unavailable": "Локальный источник событий OpenCode недоступен.",
  "trace-scope-mismatch": "Сессия не совпадает с рабочим деревом или ревизией запуска.",
  "service-unavailable": "Локальный workflow-сервис сейчас недоступен. Проверь его и повтори попытку.",
  "network-unavailable": "Нет связи с локальным workflow-сервисом. Проверь его и повтори попытку.",
  "invalid-response": "Локальный workflow-сервис вернул неожиданный ответ. Проверь его и повтори попытку.",
}

/** Starts a real local workflow run from the configured repository's current revision. */
export function GitStartPanel() {
  const runtime = ManagedRuntime.make(gitStartHttpLayer)
  const lifetime = new AbortController()
  const [repository, setRepository] = createSignal<WorkflowRepository>()
  const [task, setTask] = createSignal(pending?.task ?? "")
  const [receipt, setReceipt] = createSignal<WorkflowRun>()
  const [failure, setFailure] = createSignal<GitStartError>()
  const [busy, setBusy] = createSignal<"repository" | "start">()
  const [needsRefresh, setNeedsRefresh] = createSignal(false)

  onMount(() => void refresh())
  onCleanup(() => {
    lifetime.abort()
    void runtime.dispose()
  })

  /** Refreshes the repository snapshot without losing the task or the last receipt. */
  async function refresh() {
    if (busy() || lifetime.signal.aborted) return

    setBusy("repository")
    setFailure(undefined)

    try {
      const result = await runtime.runPromise(Effect.result(readGitRepository()), { signal: lifetime.signal })

      if (lifetime.signal.aborted) return
      if (Result.isSuccess(result)) {
        setRepository(result.success)
        setNeedsRefresh(false)
      } else {
        setNeedsRefresh(true)
        setFailure(result.failure)
      }
    } catch {
      if (!lifetime.signal.aborted) {
        setNeedsRefresh(true)
        setFailure(new GitStartError({ code: "service-unavailable" }))
      }
    } finally {
      if (!lifetime.signal.aborted) setBusy(undefined)
    }
  }

  /** Keeps one request ID for identical submissions after an uncertain HTTP result. */
  async function submit() {
    const selected = repository()
    const description = task().trim()

    if (!selected || !description || busy() || needsRefresh() || lifetime.signal.aborted) return
    if (
      pending?.task !== description ||
      pending.repoId !== selected.repoId ||
      pending.expectedBaseRevision !== selected.baseRevision
    ) {
      pending = {
        task: description,
        repoId: selected.repoId,
        expectedBaseRevision: selected.baseRevision,
        requestId: uuid(),
      }
    }

    setBusy("start")
    setFailure(undefined)

    try {
      const result = await runtime.runPromise(Effect.result(startGitRun(pending)), { signal: lifetime.signal })

      if (lifetime.signal.aborted) return
      if (Result.isSuccess(result)) {
        pending = undefined
        setReceipt(result.success)
        setTask("")
      } else {
        const code = result.failure.code

        if (code === "request-conflict") pending = undefined
        if (code === "revision-changed" || code === "repo-not-available" || code === "head-unborn")
          setNeedsRefresh(true)
        setFailure(result.failure)
      }
    } catch {
      if (!lifetime.signal.aborted) setFailure(new GitStartError({ code: "service-unavailable" }))
    } finally {
      if (!lifetime.signal.aborted) setBusy(undefined)
    }
  }

  return (
    <section class="git-start" aria-labelledby="git-start-title" aria-busy={!!busy()}>
      <div class="section-heading">
        <h2 id="git-start-title">Запуск с Git</h2>
        <button type="button" class="button" disabled={!!busy()} onClick={() => void refresh()}>
          Обновить данные Git
        </button>
      </div>
      <Show when={busy() === "repository"}>
        <p role="status" class="git-start-status">
          Читаем репозиторий…
        </p>
      </Show>
      <Show when={repository()}>
        {(current) => (
          <dl class="git-start-context">
            <dt>Ветка</dt>
            <dd>{current().branch ?? "Отсоединённый HEAD"}</dd>
            <dt>Исходный SHA</dt>
            <dd>
              <code>{current().baseRevision}</code>
            </dd>
          </dl>
        )}
      </Show>
      <Show when={failure()}>
        {(error) => (
          <p role="alert" class="error-notice">
            {failureMessages[error().code]}
            <Show when={error().currentRevision}>
              {(revision) => (
                <span class="git-start-revision">
                  Текущий SHA <code>{revision()}</code>
                </span>
              )}
            </Show>
          </p>
        )}
      </Show>
      <form
        class="git-start-form"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <label for="git-start-task">Задание</label>
        <textarea
          id="git-start-task"
          rows={3}
          maxlength={8000}
          required
          disabled={busy() === "start"}
          value={task()}
          onInput={(event) => setTask(event.currentTarget.value)}
        />
        <button
          class="button primary"
          type="submit"
          disabled={!repository() || needsRefresh() || !task().trim() || !!busy()}
        >
          {busy() === "start" ? "Запускаем…" : "Запустить с Git"}
        </button>
      </form>
      <RoutingPreview task={task()} />
      <Show when={receipt()}>
        {(run) => (
          <div class="git-start-receipt" role="status">
            <strong>Запуск принят</strong>
            <dl class="git-start-context">
              <dt>ID запуска</dt>
              <dd>
                <code>{run().runId}</code>
              </dd>
              <dt>Задание</dt>
              <dd class="git-start-task-copy">{run().task}</dd>
              <dt>Ветка</dt>
              <dd>{run().branch ?? "Отсоединённый HEAD"}</dd>
              <dt>Исходный SHA</dt>
              <dd>
                <code>{run().baseRevision}</code>
              </dd>
            </dl>
            <WorkflowLink class="button" href={historyHref(run().runId)}>
              Открыть в истории
            </WorkflowLink>
          </div>
        )}
      </Show>
    </section>
  )
}
