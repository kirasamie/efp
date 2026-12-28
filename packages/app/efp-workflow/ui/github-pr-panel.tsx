import type { WorkflowGithubPrRequest, WorkflowGithubPrSnapshot } from "@opencode/schema/efp-github"
import { uuid } from "@opencode/util/uuid"
import { Effect, ManagedRuntime } from "effect"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { CodeExecutionClient, codeExecutionHttpLayer, type CodeExecution } from "../model/code-execution-client"
import { githubPrHttpLayer, inspectGithubPr } from "../model/github-pr-client"
import { routingRequestView, transitionRoutingRequest, type RoutingRequest } from "./routing-preview-machine"
import { publicationView } from "./live-stages"
import { WorkflowLink } from "./navigation"
import { reportHref } from "./route"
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

/** Refresh only on explicit request. The persisted receipt, not the transient inspection, drives the stage. */
export function PublicationPanel(props: {
  runId: string
  receipt?: CodeExecution
  onReceipt: (receipt: CodeExecution) => void
}) {
  const controller = new AbortController()
  const [state, setState] = createSignal<RoutingRequest<number>>({ type: "idle" })
  const view = createMemo(() => routingRequestView(state()))
  const evidence = createMemo(() => publicationView(props.receipt))
  const publication = () => props.receipt?.humanReview?.decision === "accept" ? props.receipt.publication : undefined

  onCleanup(() => {
    setState((current) => transitionRoutingRequest(current, { type: "dispose" }))
    controller.abort()
  })

  /** Reuse the expected PR head, even when GitHub reported a different head on the last check. */
  async function refresh() {
    const current = publication()

    if (!current || view().pending || controller.signal.aborted) return
    const id = uuid()
    const runId = props.runId
    const input = { pullNumber: current.pullNumber, headSha: current.headSha }
    setState((prior) => transitionRoutingRequest(prior, { type: "start", id }))

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const snapshot = yield* inspectGithubPr(runId, input)
        const client = yield* CodeExecutionClient
        const receipt = yield* client.read(runId)

        return { receipt, snapshot }
      }).pipe(Effect.provide(githubPrHttpLayer), Effect.provide(codeExecutionHttpLayer), Effect.timeout("40 seconds")),
      { signal: controller.signal },
    ).catch(() => undefined)

    if (controller.signal.aborted || runId !== props.runId) return
    const saved = result?.receipt.publication

    if (!result || !saved || saved.headSha !== input.headSha || saved.pullNumber !== input.pullNumber ||
        saved.snapshot.checkedAt < result.snapshot.checkedAt) {
      setState((prior) => transitionRoutingRequest(prior, { type: "failure", id }))

      return
    }

    setState((prior) => transitionRoutingRequest(prior, { type: "success", id, value: saved.snapshot.checkedAt }))
    props.onReceipt(result.receipt)
  }

  return (
    <section class="clarification-panel" aria-label="Последняя проверка PR">
      <h3>Последняя проверка PR</h3>
      <p role="status">{view().pending ? "Проверяем PR…" : evidence().text}</p>
      <Show when={publication()}>{(saved) => (
        <>
          <dl>
            <dt>PR</dt>
            <dd>
              <Show when={evidence().href} fallback={"№" + saved().pullNumber}>
                {(href) => <a href={href()} target="_blank" rel="noopener noreferrer">PR №{saved().pullNumber} на GitHub</a>}
              </Show>
            </dd>
            <dt>SHA правки</dt>
            <dd><code title={saved().headSha}>{saved().headSha.slice(0, 12)}</code></dd>
            <Show when={saved().snapshot.headSha !== saved().headSha && saved().snapshot.headSha}>
              {(head) => <><dt>Ветка на GitHub</dt><dd><code title={head()}>{head().slice(0, 12)}</code></dd></>}
            </Show>
            <dt>Проверено</dt>
            <dd>{formatCheckedAt(saved().snapshot.checkedAt)}</dd>
          </dl>
          <For each={saved().snapshot.findings.filter((item) => item.state === "blocked" || item.state === "pending")}>
            {(item) => <p>{findings[item.state].text} · {item.label}</p>}
          </For>
          <p>Проверка обращается к GitHub без вызова моделей.</p>
          <button type="button" class="button" disabled={view().pending} onClick={() => void refresh()}>
            Обновить проверку PR
          </button>
          <Show when={view().error}>
            <p role="alert" class="error-notice">Не удалось подтвердить обновление. Показана последняя сохранённая проверка.</p>
          </Show>
        </>
      )}</Show>
      <p><WorkflowLink href={reportHref(props.runId)}>Открыть отчёт запуска</WorkflowLink></p>
    </section>
  )
}
