import type { StartWorkflow, WorkflowRepository, WorkflowRun } from "@opencode/schema/efp-workflow"
import { uuid } from "@opencode/util/uuid"
import { Effect, Layer, ManagedRuntime, Result } from "effect"
import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { GitStartError, gitStartHttpLayer, readGitClarification, readGitRepository, readGitRun, startGitRun } from "../model/git-start-client"
import { canPrepareRetry, retryTask, CodeExecutionClient, codeExecutionHttpLayer } from "../model/code-execution-client"
import { WorkflowLink } from "./navigation"
import { historyHref, runHref } from "./route"
import { RoutingPreview } from "./routing-preview"
import "./git-start-panel.css"

// Keep an in-flight key through route changes without persisting the task outside the current document.
const pendingStarts = new Map<string, StartWorkflow>()

const failureMessages: Record<GitStartError["code"], string> = {
  "invalid-input": "Проверь задание и повтори запуск.",
  "invalid-origin": "Этот адрес страницы не разрешён локальным сервисом.",
  "repo-not-available": "Укажи Git-репозиторий в настройках локального сервиса и обнови данные.",
  "head-unborn": "Нужна локальная ветка develop с коммитом. Подготовь её и повтори проверку Git.",
  "git-unavailable": "Локальный сервис не может запустить Git. Проверь установку Git и обнови данные.",
  "git-timeout": "Git не ответил вовремя. Повтори попытку.",
  "git-failed": "Сервису не удалось подготовить ветку. Проверь состояние репозитория и повтори запуск.",
  "revision-changed": "HEAD изменился с момента загрузки. Обнови данные Git перед запуском.",
  "request-conflict": "Этот идентификатор уже использован для другого задания. Повтори запуск.",
  "sequence-changed": "История запуска обновилась. Проверь данные Git.",
  "invalid-transition": "Сервис отклонил действие для текущего состояния запуска.",
  "run-not-found": "Не удалось найти этот запуск в истории.",
  "provider-unconfigured": "Провайдер моделей пока не настроен.",
  "provider-in-progress": "Проверка модели уже запущена.",
  "budget-unavailable": "Сервер не смог подтвердить лимит задачи. Проверь профиль Workflow.",
  "trace-unconfigured": "Подключение к OpenCode Desktop не настроено.",
  "trace-source-unavailable": "Локальный источник событий OpenCode недоступен.",
  "trace-scope-mismatch": "Сессия не совпадает с рабочим деревом или ревизией запуска.",
  "service-unavailable": "Локальный workflow-сервис сейчас недоступен. Проверь его и повтори попытку.",
  "network-unavailable": "Нет связи с локальным workflow-сервисом. Проверь его и повтори попытку.",
  "invalid-response": "Локальный workflow-сервис вернул неожиданный ответ. Проверь его и повтори попытку.",
}

/** Starts a real local workflow run from the configured repository's development base. */
export function GitStartPanel(props: { retryOf?: string; onStarted: (runId: string) => void }) {
  const runtime = ManagedRuntime.make(Layer.merge(gitStartHttpLayer, codeExecutionHttpLayer))
  const lifetime = new AbortController()
  const [repository, setRepository] = createSignal<WorkflowRepository>()
  const [task, setTask] = createSignal(
    [...pendingStarts.values()].findLast((input) => input.retryOf === props.retryOf)?.task ?? "",
  )
  const [retryReady, setRetryReady] = createSignal(!props.retryOf)
  const [retryComment, setRetryComment] = createSignal<string>()
  const [receipt, setReceipt] = createSignal<WorkflowRun>()
  const [failure, setFailure] = createSignal<GitStartError>()
  const [busy, setBusy] = createSignal<"repository" | "start">()
  const [needsRefresh, setNeedsRefresh] = createSignal(false)

  onMount(() => void refresh())
  onCleanup(() => {
    lifetime.abort()
    void runtime.dispose()
  })

  /** Loads Git context without losing the task or the last receipt. */
  async function refresh() {
    if (busy() || lifetime.signal.aborted) return

    setBusy("repository")
    setFailure(undefined)

    try {
      const retryOf = props.retryOf
      const load = Effect.gen(function* () {
        const selected = yield* readGitRepository()
        if (!retryOf || retryReady()) return { selected }
        const client = yield* CodeExecutionClient
        const parent = yield* readGitRun(retryOf)
        const receipt = yield* client.read(retryOf)
        if (parent.repoId !== selected.repoId || !canPrepareRetry(receipt))
          return yield* new GitStartError({ code: "invalid-transition" })
        const context = yield* readGitClarification(retryOf)
        return { selected, parent, answer: context.checkpoint?.answer?.text, comment: receipt.humanReview?.comment }
      })
      const result = await runtime.runPromise(Effect.result(load), { signal: lifetime.signal })

      if (lifetime.signal.aborted) return
      if (Result.isSuccess(result)) {
        setRepository(result.success.selected)
        setNeedsRefresh(false)
        const parent = result.success.parent
        if (parent) {
          const comment = result.success.comment
          const prompt = retryTask(parent.task, result.success.answer, comment)
          setTask((draft) => draft || prompt)
          setRetryComment(comment)
          setRetryReady(true)
        }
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

    if (!selected || !description || !retryReady() || busy() || needsRefresh() || lifetime.signal.aborted) return
    const intent = JSON.stringify([selected.repoId, props.retryOf, selected.baseRevision, description])
    const pending = pendingStarts.get(intent) ?? {
      task: description,
      repoId: selected.repoId,
      expectedBaseRevision: selected.baseRevision,
      requestId: uuid(),
      ...(props.retryOf ? { retryOf: props.retryOf } : {}),
    }
    pendingStarts.set(intent, pending)

    setBusy("start")
    setFailure(undefined)

    try {
      const result = await runtime.runPromise(Effect.result(startGitRun(pending)), { signal: lifetime.signal })

      if (lifetime.signal.aborted) return
      if (Result.isSuccess(result)) {
        pendingStarts.delete(intent)
        setReceipt(result.success)
        setTask("")
        props.onStarted(result.success.runId)
      } else {
        const code = result.failure.code

        if (code === "request-conflict") pendingStarts.delete(intent)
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
        <h2 id="git-start-title">{props.retryOf ? "Новая попытка" : "Запуск с Git"}</h2>
      </div>
      <Show when={props.retryOf}>
        {(parent) => (
          <div class="git-start-retry">
            <p>Проверь задание перед запуском. Попытка начнётся с текущей ревизии develop.</p>
            <Show when={repository()?.baseRevision}>
              {(revision) => <p>Исходный SHA <code>{revision()}</code></p>}
            </Show>
            <WorkflowLink class="button" href={runHref(parent())}>Предыдущая попытка</WorkflowLink>
            <Show when={retryComment()}>
              {(comment) => <p>Комментарий к правке: {comment()}</p>}
            </Show>
          </div>
        )}
      </Show>
      <Show when={busy() === "repository"}>
        <p role="status" class="git-start-status">
          Читаем репозиторий…
        </p>
      </Show>
      <Show when={failure()}>
        {(error) => (
          <>
            <p role="alert" class="error-notice">{failureMessages[error().code]}</p>
            <Show when={needsRefresh()}>
              <button type="button" class="button" disabled={!!busy()} onClick={() => void refresh()}>
                Повторить проверку Git
              </button>
            </Show>
          </>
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
          disabled={busy() === "start" || !retryReady()}
          value={task()}
          onInput={(event) => setTask(event.currentTarget.value)}
        />
        <button
          class="button primary"
          type="submit"
          disabled={!repository() || !retryReady() || needsRefresh() || !task().trim() || !!busy()}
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
            <div class="toolbar-actions">
              <WorkflowLink class="button" href={runHref(run().runId)}>
                Открыть пайплайн
              </WorkflowLink>
              <WorkflowLink class="button" href={historyHref(run().runId)}>
                Открыть в истории
              </WorkflowLink>
            </div>
          </div>
        )}
      </Show>
    </section>
  )
}
