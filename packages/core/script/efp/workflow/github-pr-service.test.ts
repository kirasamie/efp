import { expect, test } from "bun:test"
import { Effect } from "effect"
import { GithubPrService, githubPrLayer, type GithubPrConfig, type GithubPrPolicy } from "./github-pr-service"

const repo = { full_name: "owner/efp" }
const headSha = "a".repeat(40)
const baseRevision = "b".repeat(40)
const branch = "feature/example"
const input = { pullNumber: 14, headSha }
const valid = {
  number: 14,
  state: "open",
  draft: false,
  merged: false,
  changed_files: 0,
  labels: [],
  head: { sha: headSha, ref: branch, repo },
  base: { ref: "develop", repo, sha: baseRevision },
}
const paths = ["efp-workflow", "efp-pr-template", "check-test", "check-bot-scope"]
const policy: GithubPrPolicy = {
  targetBranch: "develop",
  requiredWorkflows: new Map(paths.map((name) => [`.github/workflows/${name}.yml`, name])),
  blockingLabel: (name) => name === "blocked",
  complianceComment: (login, body) => login === "github-actions[bot]" && body.includes("<!-- issue-compliance -->"),
}
const green = paths.map((name, index) => ({
  id: index + 10,
  path: `.github/workflows/${name}.yml`,
  event: "pull_request",
  head_sha: headSha,
  head_branch: branch,
  head_repository: repo,
  status: "completed",
  conclusion: "success",
  pull_requests: [{ number: 14 }],
}))

/** Replaces the GitHub client with strict offline responses on its fixed API origin. */
function fixture(handler?: (url: URL, count: number) => Response | undefined) {
  let count = 0
  const calls: URL[] = []
  const config: GithubPrConfig = {
    repository: repo.full_name,
    fetch: async (target, init) => {
      const url = new URL(target)
      calls.push(url)
      expect(url.origin).toBe("https://api.github.com")
      expect(init?.method).toBe("GET")
      expect(init?.redirect).toBe("error")
      expect(new Headers(init?.headers).get("authorization")).toBeNull()
      const path = url.pathname
      const number = path.endsWith("/pulls/14") ? ++count : count
      const override = handler?.(url, number)
      if (override) return override
      if (path.endsWith("/pulls/14")) return Response.json(valid)
      if (path.endsWith("/actions/runs")) {
        expect(url.searchParams.get("head_sha")).toBe(headSha)
        return Response.json({ workflow_runs: green })
      }
      if (path.endsWith("/check-runs")) {
        expect(path).toBe("/repos/owner/efp/commits/" + headSha + "/check-runs")
        expect(url.searchParams.get("filter")).toBe("latest")
        return Response.json({ check_runs: [] })
      }
      if (path.endsWith("/comments") || path.endsWith("/reviews") || path.endsWith("/files")) return Response.json([])
      throw new Error("Unexpected request")
    },
  }
  return { calls, config }
}

/** Runs the public inspector against the fixture, preserving its Effect Layer boundary. */
function inspect(config?: GithubPrConfig, expectedBranch = branch, rules = policy) {
  return Effect.runPromise(
    Effect.flatMap(GithubPrService, (github) => github.inspect(input, expectedBranch, baseRevision)).pipe(
      Effect.provide(githubPrLayer(rules, config)),
    ),
  )
}

test("passes only once the PR and four required workflows match the pinned branch and SHA", async () => {
  const { config, calls } = fixture()
  const result = await inspect(config)
  expect(result).toMatchObject({ state: "passed", headSha, pullUrl: "https://github.com/owner/efp/pull/14" })
  expect(result.findings).toHaveLength(4)
  expect(calls.at(-1)?.pathname).toBe("/repos/owner/efp/pulls/14")
  expect(calls).toHaveLength(8)
})

test("applies the consuming project's branch and required checks", async () => {
  const workflow = ".github/workflows/custom.yml"
  const { config } = fixture((url) => {
    if (url.pathname.endsWith("/pulls/14")) return Response.json({ ...valid, base: { ...valid.base, ref: "integration" } })
    if (url.pathname.endsWith("/actions/runs")) {
      return Response.json({ workflow_runs: [{ ...green[0], path: workflow }] })
    }
  })
  expect(
    await inspect(config, branch, {
      ...policy,
      targetBranch: "integration",
      requiredWorkflows: new Map([[workflow, "Custom CI"]]),
    }),
  ).toMatchObject({ state: "passed", findings: [{ label: "Custom CI", state: "passed" }] })
})

test("rejects foreign branches and reports a race without presenting stale successes", async () => {
  const branchMismatch = fixture()
  expect((await inspect(branchMismatch.config, "feature/different")).state).toBe("blocked")
  expect(branchMismatch.calls).toHaveLength(1)

  const movedSha = "b".repeat(40)
  const race = fixture((url, count) => {
    if (url.pathname.endsWith("/pulls/14") && count === 2) {
      return Response.json({ ...valid, head: { ...valid.head, sha: movedSha } })
    }
  })
  const result = await inspect(race.config)
  expect(result).toMatchObject({ state: "stale", headSha: movedSha })
  expect(result.findings).toHaveLength(1)
})

test("a missing exact check or latest incomplete job never passes", async () => {
  const { config } = fixture((url) => {
    if (!url.pathname.endsWith("/actions/runs")) return
    return Response.json({
      workflow_runs: [
        ...green.slice(1),
        { ...green[0], head_sha: "b".repeat(40) },
        { ...green[1], id: 45, status: "queued", conclusion: null },
      ],
    })
  })
  const result = await inspect(config)
  expect(result.state).toBe("pending")
  expect(result.findings.filter(({ state }) => state === "pending")).toHaveLength(2)
})

test("follows bounded list pages, withholds raw comment text, and blocks trusted compliance and active reviews", async () => {
  const { config } = fixture((url) => {
    if (url.pathname.endsWith("/issues/14/comments")) {
      if (url.searchParams.get("page") === "1") {
        return Response.json([], { headers: { link: '<https://untrusted.example/>; rel="next"' } })
      }
      return Response.json([
        {
          id: 7,
          user: { login: "github-actions[bot]", type: "Bot", id: 1 },
          body: "<!-- issue-compliance --> PRIVATE_PAYLOAD",
        },
      ])
    }
    if (url.pathname.endsWith("/reviews")) {
      return Response.json([{ id: 42, user: { login: "reviewer", type: "User", id: 2 }, state: "CHANGES_REQUESTED" }])
    }
  })
  const result = await inspect(config)
  expect(result.state).toBe("blocked")
  expect(result.findings.filter(({ state }) => state === "blocked")).toHaveLength(2)
  expect(JSON.stringify(result)).not.toContain("PRIVATE_PAYLOAD")
})

test("withholds a verdict when GitHub is inaccessible or pages exceed the limit", async () => {
  expect((await inspect()).state).toBe("unavailable")
  const inaccessible = fixture(() => new Response("PRIVATE_ERROR", { status: 429 }))
  const response = await inspect(inaccessible.config)
  expect(response.state).toBe("unavailable")
  expect(JSON.stringify(response)).not.toContain("PRIVATE_ERROR")

  const endless = fixture((url) => {
    if (url.pathname.endsWith("/issues/14/comments")) {
      return Response.json([], { headers: { link: '<https://api.github.com/>; rel="next"' } })
    }
  })
  expect((await inspect(endless.config)).state).toBe("unavailable")
  expect(endless.calls.filter(({ pathname }) => pathname.endsWith("/issues/14/comments"))).toHaveLength(4)
})

test("rejects dot-segment repositories without issuing a request", async () => {
  const { config, calls } = fixture()
  for (const repository of ["owner/.", "owner/.."]) {
    expect((await inspect({ ...config, repository })).state).toBe("unavailable")
  }
  expect(calls).toHaveLength(0)
})

test("cancels the other reads when one evidence source fails", async () => {
  const { config } = fixture()
  const calls: AbortSignal[] = []
  const upstream = config.fetch
  if (!upstream) throw new Error("Missing test transport")
  const result = await inspect({
    ...config,
    fetch: (target, init) => {
      const path = new URL(target).pathname
      if (path.endsWith("/reviews")) return Promise.resolve(new Response(null, { status: 503 }))
      if (!path.endsWith("/issues/14/comments")) return upstream(target, init)
      const signal = init?.signal
      if (!signal) throw new Error("Expected an abort signal")
      calls.push(signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("Fixture aborted")), { once: true })
      })
    },
  })
  expect(result.state).toBe("unavailable")
  expect(calls).toHaveLength(1)
  expect(calls[0].aborted).toBe(true)
})

test("holds the verdict if required CI files are edited or renamed", async () => {
  for (const file of [
    { filename: ".github/actions/local/action.yml" },
    { filename: "docs/archive.yml", previous_filename: ".github/workflows/check-test.yml" },
  ]) {
    const { config } = fixture((url) => {
      if (url.pathname.endsWith("/pulls/14")) return Response.json({ ...valid, changed_files: 1 })
      if (url.pathname.endsWith("/files")) return Response.json([file])
    })
    const result = await inspect(config)
    expect(result.state).toBe("pending")
    expect(result.findings.some(({ label }) => label.includes("ручное ревью"))).toBe(true)
  }
})

test("withholds the verdict when changed files have not been accounted for", async () => {
  const { config } = fixture((url) => {
    if (url.pathname.endsWith("/pulls/14")) return Response.json({ ...valid, changed_files: 1 })
  })
  expect((await inspect(config)).state).toBe("unavailable")
})

test("reports only terminal or still-pending latest checks on the exact head", async () => {
  for (const [status, conclusion, state] of [
    ["completed", "skipped", "passed"],
    ["completed", "neutral", "passed"],
    ["completed", "failure", "blocked"],
    ["in_progress", null, "pending"],
  ] as const) {
    const { config } = fixture((url) => {
      if (url.pathname.endsWith("/check-runs")) {
        return Response.json({ check_runs: [{ head_sha: headSha, status, conclusion }] })
      }
    })
    expect((await inspect(config)).state).toBe(state)
  }
})

test("deduplicates only a failed job of the exact latest PR workflow and keeps independent repair blockers", async () => {
  const pull = valid
  const run = { ...green[0], id: 45, check_suite_id: 501, conclusion: "failure" }
  const successful = { ...green[2], id: 46, check_suite_id: 507 }
  const sibling = { id: successful.check_suite_id }
  const job = { head_sha: headSha, status: "completed", conclusion: "failure", check_suite: { id: 501 } }
  const previous = { ...run, id: 44, check_suite_id: 500 }
  const evidence = (extra: object[] = [], latest = run, after = pull) => fixture((url, count) => {
    if (url.pathname.endsWith("/pulls/14")) return Response.json(count === 1 ? pull : after)
    if (url.pathname.endsWith("/actions/runs"))
      return Response.json({ workflow_runs: [...green, previous, latest, successful] })
    if (url.pathname.endsWith("/check-runs"))
      return Response.json({ check_runs: [
        job, { ...job, conclusion: "skipped" },
        { ...job, check_suite: sibling, conclusion: "success" },
        { ...job, check_suite: sibling, conclusion: "skipped" },
        ...extra,
      ] })
  }).config
  const result = await inspect(evidence())
  expect(result.state).toBe("blocked")
  expect(result.findings.filter(({ state }) => state === "blocked" || state === "pending")).toEqual([
    { label: "efp-workflow", state: "blocked", failedWorkflow: true, url: "https://github.com/owner/efp/actions/runs/45" },
  ])
  for (const other of [
    { ...job, check_suite: { id: previous.check_suite_id } },
    { ...job, check_suite: sibling },
    { ...job, check_suite: sibling, conclusion: null },
    { ...job, check_suite: null },
    { ...job, conclusion: "cancelled" },
    { ...job, conclusion: "skipped", check_suite: { id: 502 } },
    { ...job, conclusion: "skipped", check_suite: null },
    { ...job, conclusion: "unknown" },
    { ...job, status: "in_progress", conclusion: null },
  ]) {
    const snapshot = await inspect(evidence([other]))
    expect(snapshot.findings.some((finding) =>
      !finding.failedWorkflow && (finding.state === "pending" || finding.state === "blocked"),
    )).toBe(true)
  }
  for (const latest of [{ ...run, conclusion: "cancelled" }, { ...run, head_branch: "feature/other" }]) {
    const snapshot = await inspect(evidence([], latest))
    expect(snapshot.findings.some((finding) => finding.failedWorkflow)).toBe(false)
  }
  const moved = fixture((url) => {
    if (url.pathname.endsWith("/pulls/14")) return Response.json({ ...pull, base: { ...pull.base, sha: "d".repeat(40) } })
  })
  expect((await inspect(moved.config)).state).toBe("stale")
  expect(moved.calls).toHaveLength(1)
  for (const changed of [
    { ...pull, draft: true },
    { ...pull, head: { ...pull.head, sha: "c".repeat(40) } },
    { ...pull, base: { ...pull.base, sha: "d".repeat(40) } },
  ]) expect((await inspect(evidence([], run, changed))).state).toBe("stale")
})
