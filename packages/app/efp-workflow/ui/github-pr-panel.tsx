import type { WorkflowGithubPrRequest, WorkflowGithubPrSnapshot } from "@opencode/schema/efp-github"
import { uuid } from "@opencode/util/uuid"
import { Effect, ManagedRuntime } from "effect"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { githubPrHttpLayer, inspectGithubPr } from "../model/github-pr-client"
import { routingRequestView, transitionRoutingRequest, type RoutingRequest } from "./routing-preview-machine"
import "./github-pr-panel.css"

const states = {
  passed: { text: "Проверки пройдены", badge: "passed" },
  pending: { text: "Проверки ещё идут", badge: "pending" },
  blocked: { text: "Есть блокеры", badge: "failed" },
  unavailable: { text: "Результат недоступен", badge: "pending" },
  stale: { text: "SHA изменился", badge: "failed" },
} satisfies Record<WorkflowGithubPrSnapshot["state"], { text: string; badge: string }>

const findings = {
  passed: { text: "Пройдено", badge: "passed" },
  pending: { text: "Ожидается", badge: "pending" },
  blocked: { text: "Блокер", badge: "failed" },
  info: { text: "Сведения", badge: "pending" },
} satisfies Record<WorkflowGithubPrSnapshot["findings"][number]["state"], { text: string; badge: string }>

const clock = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" })

/** Allows direct links to public GitHub pages and rejects other destinations. */
function githubLink(value: string | null) {
  if (!value) return
  const url = URL.parse(value)
  if (url?.origin === "https://github.com" && !url.username && !url.password) return url.href
}

/** Validates the exact PR head without conflating it with the original workflow revision. */
function parseRequest(pullNumber: string, headSha: string): WorkflowGithubPrRequest | undefined {
  const number = Number(pullNumber)
  const sha = headSha.trim().toLowerCase()
  if (/^[1-9]\d{0,15}$/.test(pullNumber) && number <= 2_147_483_647 && /^[a-f0-9]{40}$/.test(sha)) {
    return { pullNumber: number, headSha: sha }
  }
}

/** Displays the CI and review evidence read from GitHub for the explicitly requested revision. */
export function GithubPrPanel(props: { runId: string }) {
  const runtime = ManagedRuntime.make(githubPrHttpLayer)
  const [pullNumber, setPullNumber] = createSignal("")
  const [headSha, setHeadSha] = createSignal("")
  const [state, setState] = createSignal<RoutingRequest<WorkflowGithubPrSnapshot>>({ type: "idle" })
  const request = createMemo(() => parseRequest(pullNumber(), headSha()))
  const view = createMemo(() => routingRequestView(state()))
  const liveStatus = createMemo(() => {
    const { pending, value } = view()
    if (pending) return "Проверяем PR…"
    if (value) return states[value.state].text
  })
  let controller: AbortController | undefined

  /** Cancels the old lookup when its input changes. */
  function reset() {
    controller?.abort()
    setState((current) => transitionRoutingRequest(current, { type: "reset" }))
  }

  onCleanup(() => {
    setState((current) => transitionRoutingRequest(current, { type: "dispose" }))
    controller?.abort()
    void runtime.dispose()
  })

  /** Claims one attempt synchronously and ignores late completions after editing or teardown. */
  async function check() {
    const input = request()
    if (!input || view().pending) return

    const id = uuid()
    const active = new AbortController()
    controller = active
    setState((current) => transitionRoutingRequest(current, { type: "start", id }))
    try {
      const value = await runtime.runPromise(inspectGithubPr(props.runId, input).pipe(Effect.timeout("32 seconds")), {
        signal: active.signal,
      })
      setState((current) => transitionRoutingRequest(current, { type: "success", id, value }))
    } catch {
      setState((current) => transitionRoutingRequest(current, { type: "failure", id }))
    }
  }

  return (
    <section class="report-panel github-pr-panel" aria-labelledby="github-pr-heading">
      <div class="section-heading">
        <h2 id="github-pr-heading">Проверка GitHub PR</h2>
      </div>
      <form
        class="github-pr-form"
        onSubmit={(event) => {
          event.preventDefault()
          void check()
        }}
      >
        <label>
          Номер PR
          <input
            required
            inputmode="numeric"
            pattern="[1-9][0-9]*"
            maxlength={16}
            value={pullNumber()}
            onInput={(event) => {
              setPullNumber(event.currentTarget.value)
              reset()
            }}
          />
        </label>
        <label>
          SHA ветки PR
          <input
            required
            spellcheck={false}
            autocomplete="off"
            maxlength={40}
            aria-describedby="github-pr-sha-hint"
            value={headSha()}
            onInput={(event) => {
              setHeadSha(event.currentTarget.value)
              reset()
            }}
          />
        </label>
        <p id="github-pr-sha-hint" class="report-note">
          Вставь полный SHA последнего коммита ветки PR (40 символов).
        </p>
        <button type="submit" class="button" disabled={!request() || view().pending}>
          Проверить PR
        </button>
      </form>
      <p class="github-pr-feedback" classList={{ "sr-only": !!view().value }} role="status">
        {liveStatus()}
      </p>
      <Show when={view().error}>
        <p class="error-notice" role="alert">
          Не удалось проверить PR. Повтори попытку.
        </p>
      </Show>
      <Show when={view().value}>
        {(value) => (
          <>
            <dl class="run-results-meta">
              <div>
                <dt>Результат</dt>
                <dd>
                  <span class={`badge ${states[value().state].badge}`}>{states[value().state].text}</span>
                </dd>
              </div>
              <Show when={value().headSha}>
                {(sha) => (
                  <div>
                    <dt>SHA на GitHub</dt>
                    <dd>
                      <code>{sha()}</code>
                    </dd>
                  </div>
                )}
              </Show>
              <div>
                <dt>Время проверки</dt>
                <dd>{formatCheckedAt(value().checkedAt)}</dd>
              </div>
              <Show when={githubLink(value().pullUrl)}>
                {(href) => (
                  <div>
                    <dt>Ссылка</dt>
                    <dd>
                      <a href={href()} target="_blank" rel="noopener noreferrer">
                        Открыть PR на GitHub
                      </a>
                    </dd>
                  </div>
                )}
              </Show>
            </dl>
            <ul class="criteria">
              <For each={value().findings}>
                {(finding) => (
                  <li>
                    <Show when={githubLink(finding.url)} fallback={<span>{finding.label}</span>}>
                      {(href) => (
                        <a href={href()} target="_blank" rel="noopener noreferrer">
                          {finding.label}
                        </a>
                      )}
                    </Show>
                    <span class={`badge ${findings[finding.state].badge}`}>{findings[finding.state].text}</span>
                  </li>
                )}
              </For>
            </ul>
          </>
        )}
      </Show>
    </section>
  )
}

/** Formats timestamps in the local browser time zone. */
function formatCheckedAt(value: number) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? clock.format(date) : "Время неизвестно"
}
