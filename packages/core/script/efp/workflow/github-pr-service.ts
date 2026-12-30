import type { WorkflowGithubPrRequest, WorkflowGithubPrSnapshot } from "@opencode/schema/efp-github"
import { Context, Effect, Layer, Schema } from "effect"

const api = "https://api.github.com"
const repositoryPattern = /^[a-z\d][a-z\d-]{0,38}\/(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i
const shaPattern = /^[a-f\d]{40}$/
const maxPages = 4
const maxResponseBytes = 2 * 1024 * 1024

const Id = Schema.Int.check(Schema.isGreaterThan(0))
const Repository = Schema.Struct({ full_name: Schema.String })
const User = Schema.NullOr(Schema.Struct({ id: Id, login: Schema.String, type: Schema.String }))
const Pull = Schema.Struct({
  number: Id,
  state: Schema.String,
  draft: Schema.Boolean,
  merged: Schema.Boolean,
  changed_files: Schema.Natural,
  head: Schema.Struct({ sha: Schema.String, ref: Schema.String, repo: Schema.NullOr(Repository) }),
  base: Schema.Struct({ ref: Schema.String, repo: Repository, sha: Schema.optionalKey(Schema.String.check(Schema.isPattern(shaPattern))) }),
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
})
const Comment = Schema.Struct({ id: Id, user: User, body: Schema.String })
const Inline = Schema.Struct({ id: Id })
const Review = Schema.Struct({ id: Id, user: User, state: Schema.String })
const Run = Schema.Struct({
  id: Id,
  check_suite_id: Schema.optionalKey(Schema.NullOr(Id)),
  path: Schema.String,
  event: Schema.String,
  head_sha: Schema.String,
  head_branch: Schema.NullOr(Schema.String),
  head_repository: Schema.NullOr(Repository),
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  pull_requests: Schema.Array(Schema.Struct({ number: Id })),
})
const Runs = Schema.Struct({ workflow_runs: Schema.Array(Run) })
const File = Schema.Struct({ filename: Schema.String, previous_filename: Schema.optionalKey(Schema.String) })
const Checks = Schema.Struct({
  check_runs: Schema.Array(
    Schema.Struct({
      head_sha: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      check_suite: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Id }))),
    }),
  ),
})

type Finding = WorkflowGithubPrSnapshot["findings"][number]
type Pull = typeof Pull.Type
type Run = typeof Run.Type

/** Defines the consuming project's review rules independently of GitHub transport. */
export interface GithubPrPolicy {
  readonly targetBranch: string
  readonly requiredWorkflows: ReadonlyMap<string, string>
  /** Files that can change the PR verdict without being required checks themselves. */
  readonly reviewSources?: ReadonlySet<string>
  readonly blockingLabel: (name: string) => boolean
  readonly complianceComment: (login: string, body: string) => boolean
}

/** GitHub adapter configuration belongs to the backend and accepts an offline transport for tests. */
export interface GithubPrConfig {
  readonly repository: string
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
}

/** Reads an existing PR and its evidence from GitHub without writing to GitHub or the worktree. */
export class GithubPrService extends Context.Service<
  GithubPrService,
  {
    /** Pins the PR head to the request and its base to the local admission, never to caller-supplied JSON. */
    readonly inspect: (input: WorkflowGithubPrRequest, branch: string | null, baseRevision: string) => Effect.Effect<WorkflowGithubPrSnapshot>
  }
>()("EFP/GithubPrService") {}

/** Decodes no more than a fixed response budget, including chunked responses. */
async function readJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error("GitHub response unavailable")
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let result = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(result + decoder.decode())
      bytes += value.byteLength
      if (bytes > maxResponseBytes) {
        void reader.cancel().catch(() => undefined)
        throw new Error("GitHub response exceeded limit")
      }
      result += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

/** Reads each page using only a locally generated URL and rejects truncated evidence. */
function githubReader(repo: string, request: NonNullable<GithubPrConfig["fetch"]>, signal: AbortSignal) {
  async function get<A>(path: string, decode: (body: unknown) => A, params?: URLSearchParams) {
    const url = new URL("/repos/" + repo + path, api)
    if (params) url.search = params.toString()
    const response = await request(url.href, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal,
    })
    const data = decode(await readJson(response))
    return { data, next: /;\s*rel="next"/.test(response.headers.get("link") ?? "") }
  }

  async function list<A>(path: string, decode: (body: unknown) => readonly A[], filter?: URLSearchParams) {
    const params = new URLSearchParams(filter)
    // A cross-package PR can exceed 120 files. Keep the byte and request budgets
    // and leave smaller pages for evidence containing full discussions.
    params.set("per_page", path.endsWith("/files") ? "100" : "30")
    const rows: A[] = []
    for (let page = 1; page <= maxPages; page++) {
      params.set("page", String(page))
      const { data, next } = await get(path, decode, params)
      rows.push(...data)
      if (!next) return rows
    }
    throw new Error("GitHub evidence exceeded page limit")
  }
  return { get, list }
}

const decodePull = Schema.decodeUnknownSync(Pull)
const decodeComments = Schema.decodeUnknownSync(Schema.Array(Comment))
const decodeInline = Schema.decodeUnknownSync(Schema.Array(Inline))
const decodeReviews = Schema.decodeUnknownSync(Schema.Array(Review))
const decodeRuns = Schema.decodeUnknownSync(Runs)
const decodeFiles = Schema.decodeUnknownSync(Schema.Array(File))
const decodeChecks = Schema.decodeUnknownSync(Checks)

/** Checks immutable identity and the applicable release target. */
function matchesPull(pull: Pull, repository: string, number: number, branch: string, targetBranch: string) {
  return (
    pull.number === number &&
    pull.head.repo?.full_name.toLowerCase() === repository &&
    pull.base.repo.full_name.toLowerCase() === repository &&
    pull.base.ref === targetBranch &&
    pull.head.ref === branch
  )
}

/** Computes one result per trusted workflow from its latest run on this branch and revision. */
function workflowFindings(
  runs: readonly Run[],
  checks: (typeof Checks.Type)["check_runs"],
  input: WorkflowGithubPrRequest,
  branch: string,
  repo: string,
  required: GithubPrPolicy["requiredWorkflows"],
) {
  const latest = new Map<string, Run>()
  for (const run of runs) {
    if (run.head_sha !== input.headSha || run.event !== "pull_request" || run.head_branch !== branch) continue
    if (run.head_repository?.full_name.toLowerCase() !== repo) continue
    if (run.pull_requests.length && !run.pull_requests.some(({ number }) => number === input.pullNumber)) continue
    const path = run.path.split("@")[0]
    if (!required.has(path)) continue
    const current = latest.get(path)
    if (!current || run.id > current.id) latest.set(path, run)
  }

  const failedSuites = new Set<number>()
  const successfulSuites = new Set<number>()
  const findings = Array.from(required, ([path, label]): Finding => {
    const run = latest.get(path)
    if (!run) return { label: label + " · нет результата", state: "pending", url: null }
    const url = `https://github.com/${repo}/actions/runs/${run.id}`
    if (run.status !== "completed") return { label, state: "pending", url }
    // Both failed and successful suites must belong uniquely to this PR's latest required run.
    const suite = run.check_suite_id
    if (suite && run.pull_requests.length === 1 && run.pull_requests[0].number === input.pullNumber &&
        runs.filter((other) => other.check_suite_id === suite).length === 1) {
      if (run.conclusion === "success") successfulSuites.add(suite)
      if (run.conclusion === "failure" &&
          checks.some((job) => job.check_suite?.id === suite && job.status === "completed" && job.conclusion === "failure")) {
        failedSuites.add(suite)
        return { label, state: "blocked", url, failedWorkflow: true }
      }
    }
    return { label, state: run.conclusion === "success" ? "passed" : "blocked", url }
  })
  return { findings, failedSuites, successfulSuites }
}

/** Combines labels and evidence without passing raw GitHub text or arbitrary URLs to clients. */
function discussionFindings(
  pull: Pull,
  comments: readonly (typeof Comment.Type)[],
  inline: readonly (typeof Inline.Type)[],
  reviews: readonly (typeof Review.Type)[],
  url: string,
  policy: GithubPrPolicy,
) {
  const findings: Finding[] = []
  for (const { name } of pull.labels) {
    if (policy.blockingLabel(name)) {
      findings.push({ label: "Активная блокирующая метка PR", state: "blocked", url })
      break
    }
  }
  const bots = comments.filter(({ user }) => user?.type === "Bot")
  const compliance = bots
    .filter(({ user, body }) => user && policy.complianceComment(user.login, body))
    .at(-1)
  if (compliance) {
    findings.push({ label: "Замечание бота по шаблону", state: "blocked", url: url + "#issuecomment-" + compliance.id })
  }
  if (bots.length) {
    findings.push({
      label: `Комментарии ботов · ${bots.length}`,
      state: "info",
      url: url + "#issuecomment-" + bots[bots.length - 1].id,
    })
  }
  if (inline.length) {
    findings.push({
      label: `Замечания в diff · ${inline.length}. Статус обсуждений неизвестен`,
      state: "pending",
      url: url + "#discussion_r" + inline[0].id,
    })
  }

  const latest = new Map<number, typeof Review.Type>()
  for (const review of reviews) {
    if (!review.user || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue
    const previous = latest.get(review.user.id)
    if (!previous || review.id > previous.id) latest.set(review.user.id, review)
  }
  const requested = Array.from(latest.values()).filter(({ state }) => state === "CHANGES_REQUESTED")
  if (requested.length) {
    findings.push({
      label: `Ревьюеры запросили изменения · ${requested.length}`,
      state: "blocked",
      url: url + "#pullrequestreview-" + requested[0].id,
    })
  }
  return findings
}

/** Holds green verdicts when the source of required checks changes or SHA checks are incomplete. */
function additionalFindings(
  files: readonly (typeof File.Type)[],
  checks: (typeof Checks.Type)["check_runs"],
  { failedSuites, successfulSuites }: ReturnType<typeof workflowFindings>,
  url: string,
  policy: GithubPrPolicy,
) {
  const findings: Finding[] = []
  const isWorkflowSource = (path: string) =>
    policy.requiredWorkflows.has(path) || policy.reviewSources?.has(path) || path.startsWith(".github/actions/")
  if (files.some((file) => isWorkflowSource(file.filename) || isWorkflowSource(file.previous_filename ?? ""))) {
    findings.push({ label: "Изменился код CI. Требуется ручное ревью", state: "pending", url })
  }
  const pending = checks.filter(({ status }) => status !== "completed").length
  const failed = checks.filter(({ status, conclusion, check_suite }) => {
    if (status !== "completed" || ["success", "skipped", "neutral"].includes(conclusion ?? "")) return false
    return conclusion !== "failure" || !check_suite || !failedSuites.has(check_suite.id)
  }).length
  // PR-only conditions can skip jobs even in a successful required workflow. Unknown suites still block repair.
  const skipped = checks.filter(({ status, conclusion, check_suite }) =>
    status === "completed" && (conclusion === "neutral" ||
      (conclusion === "skipped" && (!check_suite || (!failedSuites.has(check_suite.id) && !successfulSuites.has(check_suite.id))))),
  ).length
  if (skipped)
    findings.push({ label: `Пропущенные и нейтральные проверки SHA · ${skipped}`, state: failedSuites.size ? "pending" : "info", url })
  if (pending) findings.push({ label: `Незавершённые проверки SHA · ${pending}`, state: "pending", url })
  if (failed) findings.push({ label: `Неуспешные проверки SHA · ${failed}`, state: "blocked", url })
  return findings
}

/** Keeps the PR envelope and SHA attached even when GitHub is still collecting evidence. */
async function inspectPull(
  repository: string,
  input: WorkflowGithubPrRequest,
  branch: string,
  baseRevision: string,
  reader: ReturnType<typeof githubReader>,
  policy: GithubPrPolicy,
): Promise<WorkflowGithubPrSnapshot> {
  const path = "/pulls/" + input.pullNumber
  const url = "https://github.com/" + repository + "/pull/" + input.pullNumber
  const snapshot = (
    state: WorkflowGithubPrSnapshot["state"],
    headSha: string | null,
    findings: readonly Finding[],
  ) => ({ state, headSha, pullUrl: url, checkedAt: Date.now(), findings })
  const { data: before } = await reader.get(path, decodePull)
  if (!matchesPull(before, repository, input.pullNumber, branch, policy.targetBranch)) {
    return snapshot("blocked", null, [{ label: "PR относится к другой ветке или репозиторию", state: "blocked", url }])
  }
  if (before.head.sha !== input.headSha) {
    return snapshot("stale", shaPattern.test(before.head.sha) ? before.head.sha : null, [
      { label: "SHA ветки PR изменился", state: "blocked", url },
    ])
  }
  // Only a merged PR for the already matched repository, branch and head can preserve its historical check.
  const merged = (): WorkflowGithubPrSnapshot => ({
    ...snapshot("blocked", input.headSha, [
      { label: "PR уже в целевой ветке. Проверка открытого PR завершена.", state: "info", url },
    ]),
    merged: true,
  })
  if (before.merged && !before.draft && before.state === "closed") return merged()
  if (before.base.sha !== baseRevision) {
    return snapshot("stale", input.headSha, [
      { label: "SHA целевой ветки не совпадает с базой запуска", state: "blocked", url },
    ])
  }
  if (before.draft || before.merged || before.state !== "open") {
    return snapshot("blocked", input.headSha, [
      { label: "PR должен быть открыт и готов к ревью", state: "blocked", url },
    ])
  }

  const pulls = "/issues/" + input.pullNumber
  const filter = new URLSearchParams({ event: "pull_request", head_sha: input.headSha, branch })
  const [comments, inline, reviews, runs, files, checks] = await Promise.all([
    reader.list(pulls + "/comments", decodeComments),
    reader.list(path + "/comments", decodeInline),
    reader.list(path + "/reviews", decodeReviews),
    reader.list("/actions/runs", (body) => decodeRuns(body).workflow_runs, filter),
    reader.list(path + "/files", decodeFiles),
    reader.list(
      "/commits/" + input.headSha + "/check-runs",
      (body) => decodeChecks(body).check_runs,
      new URLSearchParams({ filter: "latest" }),
    ),
  ])
  const { data: after } = await reader.get(path, decodePull)
  const mergedDuringCheck = after.merged && after.state === "closed"
  if (
    !matchesPull(after, repository, input.pullNumber, branch, policy.targetBranch) ||
    after.head.sha !== input.headSha ||
    after.draft ||
    (!mergedDuringCheck && (after.base.sha !== baseRevision || after.state !== "open" || after.merged))
  ) {
    const currentSha = shaPattern.test(after.head.sha) ? after.head.sha : null
    return snapshot("stale", currentSha, [{ label: "PR изменился во время проверки", state: "blocked", url }])
  }

  if (
    files.length !== before.changed_files ||
    files.length !== after.changed_files ||
    new Set(files.map(({ filename }) => filename)).size !== files.length ||
    checks.some(({ head_sha }) => head_sha !== input.headSha)
  ) {
    return snapshot("unavailable", input.headSha, [
      { label: "Не удалось сверить файлы и проверки PR", state: "pending", url },
    ])
  }

  const workflows = workflowFindings(runs, checks, input, branch, repository, policy.requiredWorkflows)
  const findings = [
    ...additionalFindings(files, checks, workflows, url, policy),
    ...workflows.findings,
    ...discussionFindings(after, comments, inline, reviews, url, policy),
  ]
  if (findings.some(({ state }) => state === "blocked")) return snapshot("blocked", input.headSha, findings)
  if (findings.some(({ state }) => state === "pending")) return snapshot("pending", input.headSha, findings)
  if (mergedDuringCheck) return merged()
  return snapshot("passed", input.headSha, findings)
}

/** Provides a public-repository inspector with a bounded deadline and sanitized failures. */
export function githubPrLayer(policy: GithubPrPolicy, config?: GithubPrConfig) {
  const repository = config?.repository.trim().toLowerCase()
  const request = config?.fetch ?? fetch
  const unavailable = (label: string): WorkflowGithubPrSnapshot => ({
    state: "unavailable",
    pullUrl: null,
    headSha: null,
    checkedAt: Date.now(),
    findings: [{ label, state: "pending", url: null }],
  })
  const inspect = (input: WorkflowGithubPrRequest, branch: string | null, baseRevision: string) => {
    if (!repository || !repositoryPattern.test(repository))
      return Effect.sync(() => unavailable("Репозиторий GitHub не настроен"))
    if (!branch) return Effect.sync(() => unavailable("У запуска нет исходной ветки"))
    if (!shaPattern.test(baseRevision)) return Effect.sync(() => unavailable("Не подтверждён SHA базы запуска"))
    return Effect.tryPromise({
      try: async (signal) => {
        const group = new AbortController()
        try {
          const combined = AbortSignal.any([signal, group.signal])
          return await inspectPull(repository, input, branch, baseRevision, githubReader(repository, request, combined), policy)
        } finally {
          group.abort()
        }
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => unavailable("Не удалось полностью проверить PR через GitHub")),
    )
  }
  return Layer.succeed(GithubPrService, GithubPrService.of({ inspect }))
}
