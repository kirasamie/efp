import type { WorkflowProviderAttempt } from "@opencode/schema/efp-workflow"
import { uuid } from "@opencode/util/uuid"
import { Effect, Result, type ManagedRuntime } from "effect"
import { For, Show, createSignal, onCleanup } from "solid-js"
import { GitStartError, testGitProvider, type GitStartClient } from "../model/git-start-client"

const statuses = {
  pending: { label: "Выполняется", style: "pending" },
  succeeded: { label: "Успешно", style: "passed" },
  failed: { label: "Ошибка", style: "failed" },
  unknown: { label: "Исход неизвестен", style: "pending" },
} as const

const failureMessage: Record<NonNullable<WorkflowProviderAttempt["failure"]>, string> = {
  "provider-auth": "Провайдер отклонил ключ.",
  "provider-rate-limit": "Провайдер ограничил частоту запросов.",
  "provider-timeout": "Истекло время ожидания.",
  "provider-reasoning-unsupported": "Для подключения не задан формат передачи уровня reasoning.",
  "provider-unavailable": "Провайдер недоступен.",
  "provider-invalid-response": "Провайдер вернул неожиданный ответ.",
}

const number = new Intl.NumberFormat("ru-RU")

/** Shows model checks and issues a new request only after an explicit local action. */
export function ProviderAttempts(props: {
  runId: string
  available: boolean
  attempts: readonly WorkflowProviderAttempt[]
  runtime: ManagedRuntime.ManagedRuntime<GitStartClient, never>
  onRecorded: () => void
}) {
  const life = new AbortController()
  const [busy, setBusy] = createSignal(false)
  const [pendingKey, setPendingKey] = createSignal<string>()
  const [failure, setFailure] = createSignal<GitStartError>()
  const hasActiveAttempt = () => props.attempts.some((attempt) => attempt.status === "pending")
  onCleanup(() => life.abort())

  /** Retains the same idempotency key if the browser did not receive a result. */
  async function check() {
    if (busy() || !props.available || hasActiveAttempt()) return
    const key = pendingKey() ?? uuid()
    setPendingKey(key)
    setFailure(undefined)
    setBusy(true)

    try {
      const result = await props.runtime.runPromise(Effect.result(testGitProvider(props.runId, key)), {
        signal: life.signal,
      })
      if (life.signal.aborted) return
      if (Result.isFailure(result)) {
        setFailure(result.failure)
        return
      }
      setPendingKey(undefined)
      props.onRecorded()
    } catch {
      if (!life.signal.aborted) setFailure(new GitStartError({ code: "service-unavailable" }))
    } finally {
      if (!life.signal.aborted) setBusy(false)
    }
  }

  return (
    <section class="report-panel" aria-labelledby="provider-attempt-title">
      <div class="section-heading">
        <h2 id="provider-attempt-title">Проверка модели</h2>
        <button
          type="button"
          class="button"
          disabled={busy() || !props.available || hasActiveAttempt()}
          onClick={() => void check()}
        >
          {busy() ? "Проверяем…" : pendingKey() ? "Повторить запрос" : "Проверить API"}
        </button>
      </div>
      <p class="report-note">Отправляет короткий тестовый запрос и расходует лимит настроенного API.</p>
      <Show when={failure()}>
        {(error) => (
          <p role="alert" class="report-note">
            {error().code === "budget-unavailable"
              ? "Проверка API не поддерживает резерв в пределах лимита задачи. Запрос не отправлен."
              : error().code === "provider-unconfigured"
              ? "Провайдер пока не настроен. Укажи его в локальном env-файле сервиса."
              : error().code === "provider-in-progress"
                ? "Проверка уже запущена. Обнови отчёт, чтобы увидеть результат."
                : "Не удалось получить ответ о проверке. Повтори запрос."}
          </p>
        )}
      </Show>
      <Show when={props.attempts.length}>
        <ul class="criteria">
          <For each={props.attempts}>
            {(attempt) => (
              <li>
                <span>
                  <strong>{attempt.model}</strong> · {attempt.provider}
                  <div class="report-note">
                    {attempt.usage === null
                      ? "Расход неизвестен"
                      : number.format(attempt.usage.totalTokens) + " токенов"}
                    {attempt.finishedAt !== null
                      ? " · " + number.format(Math.max(0, attempt.finishedAt - attempt.startedAt)) + " мс"
                      : ""}
                    {attempt.failure ? " · " + failureMessage[attempt.failure] : ""}
                  </div>
                </span>
                <span class={`badge ${statuses[attempt.status].style}`}>{statuses[attempt.status].label}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}
