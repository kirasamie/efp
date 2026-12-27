import { WorkflowGithubPrSnapshot } from "@opencode/schema/efp-github"
import { WorkflowRepository, WorkflowRun } from "@opencode/schema/efp-workflow"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"

const origin = "http://127.0.0.1:4176"
const client = { "X-EFP-Client": "workflow" }
const commandHeaders = { ...client, origin, "content-type": "application/json" }
const repository = "example/efp-fixture"
const task = "Private synthetic task marker f7344136"
const remoteMarker = "Untrusted remote error marker a809aaf4"
const expected = { pullNumber: 23, headSha: "0123456789abcdef0123456789abcdef01234567" }
const decodeRepository = Schema.decodeUnknownSync(WorkflowRepository)
const decodeRun = Schema.decodeUnknownSync(WorkflowRun)
const decodeSnapshot = Schema.decodeUnknownSync(WorkflowGithubPrSnapshot, { onExcessProperty: "error" })

/** Provides one inaccessible PR and one PR whose exact Workflow checks all passed. */
function githubResponse(url: URL, baseRevision: string) {
  const { pathname } = url
  const repo = { full_name: repository }
  const branch = "feature/workflow_github"

  if (pathname === `/repos/${repository}/pulls/23`) {
    return Response.json({ message: remoteMarker }, { status: 404 })
  }
  if (pathname === `/repos/${repository}/pulls/24`) {
    return Response.json({
      number: 24,
      state: "open",
      draft: false,
      merged: false,
      changed_files: 0,
      labels: [],
      head: { sha: expected.headSha, ref: branch, repo },
      base: { ref: "develop", repo, sha: baseRevision },
    })
  }
  if (pathname === `/repos/${repository}/actions/runs`) {
    expect(url.searchParams.get("head_sha")).toBe(expected.headSha)
    return Response.json({
      workflow_runs: ["efp-workflow", "efp-pr-template", "check-test", "check-bot-scope"].map((name, index) => ({
        id: index + 10,
        path: `.github/workflows/${name}.yml`,
        event: "pull_request",
        head_sha: expected.headSha,
        head_branch: branch,
        head_repository: repo,
        status: "completed",
        conclusion: "success",
        pull_requests: [{ number: 24 }],
      })),
    })
  }
  if (pathname.endsWith("/comments") || pathname.endsWith("/reviews")) return Response.json([])
  if (pathname === `/repos/${repository}/pulls/24/files`) return Response.json([])
  if (pathname === `/repos/${repository}/commits/${expected.headSha}/check-runs`) {
    expect(url.searchParams.get("filter")).toBe("latest")
    return Response.json({ check_runs: [] })
  }

  throw new Error("Unexpected GitHub fixture path")
}

/** Creates an isolated, committed feature worktree without inherited Git settings or remotes. */
function initializeFixture(root: string) {
  const toolEnv = Object.fromEntries(
    ["PATH", "SystemRoot", "WINDIR", "PATHEXT", "TEMP", "TMP", "TMPDIR"].map((key) => [key, process.env[key]]),
  )
  for (const args of [
    ["init", "--template=", "-b", "feature/workflow_github"],
    ["commit", "--allow-empty", "-m", "EFP GitHub HTTP fixture"],
  ]) {
    const result = Bun.spawnSync(
      [
        "git",
        "-C",
        root,
        "-c",
        "user.name=EFP GitHub HTTP Test",
        "-c",
        "user.email=efp@example.test",
        "-c",
        "commit.gpgsign=false",
        "-c",
        `core.hooksPath=${join(root, ".no-hooks")}`,
        ...args,
      ],
      {
        env: {
          ...toolEnv,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        },
      },
    )
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
}

/** Admits a synthetic task against the temporary repository's actual Git pin. */
async function admit(url: URL) {
  const context = await fetch(new URL("/api/efp/repository", url), { headers: client })
  expect(context.status).toBe(200)
  const { repoId, baseRevision } = decodeRepository(await context.json())
  const response = await fetch(new URL("/api/efp/runs", url), {
    method: "POST",
    headers: commandHeaders,
    body: JSON.stringify({ repoId, expectedBaseRevision: baseRevision, requestId: "github-http-fixture", task }),
  })
  expect(response.status).toBe(201)
  return decodeRun(await response.json())
}

/** Sends the body through the normal PR inspection HTTP endpoint. */
function inspect(url: URL, id: string, input: unknown, headers: RequestInit["headers"] = commandHeaders) {
  return fetch(new URL(`/api/efp/runs/${id}/github-pr`, url), {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  })
}

/** Verifies the failure envelope without exposing request or repository details. */
async function expectFailure(response: Response, status: number, code: string) {
  expect(response.status).toBe(status)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(await response.json()).toEqual({ code })
}

test("resolves the owned Workflow run before contacting GitHub and omits local and remote private data", async () => {
  const root = await mkdtemp(join(tmpdir(), "efp-github-http-"))
  try {
    initializeFixture(root)
    let baseRevision = ""
    const requests: { url: string; method: string; body: RequestInit["body"]; headers: Headers }[] = []
    const server = startWorkflowServer(0, undefined, {
      repoRoot: root,
      webOrigin: origin,
      dbPath: join(root, ".git", "workflow.sqlite"),
      githubPr: {
        repository,
        fetch: async (url, init) => {
          requests.push({ url, method: init?.method ?? "GET", body: init?.body, headers: new Headers(init?.headers) })
          return githubResponse(new URL(url), baseRevision)
        },
      },
    })
    try {
      const run = await admit(server.url)
      baseRevision = run.baseRevision
      expect(run.branch).toBe("feature/workflow_github")
      expect(run.baseRevision).not.toBe(expected.headSha)
      await expectFailure(await inspect(server.url, "missing-run", expected), 404, "run-not-found")
      await expectFailure(
        await inspect(server.url, run.runId, expected, { ...commandHeaders, origin: "https://foreign.example.test" }),
        403,
        "invalid-origin",
      )
      await expectFailure(
        await inspect(server.url, run.runId, expected, { origin, "content-type": "application/json" }),
        403,
        "invalid-origin",
      )
      await expectFailure(
        await inspect(server.url, run.runId, { ...expected, headSha: "not-a-sha" }),
        400,
        "invalid-input",
      )
      await expectFailure(await inspect(server.url, run.runId, { ...expected, repository }), 400, "invalid-input")
      expect(requests).toHaveLength(0)

      const response = await inspect(server.url, run.runId, expected)
      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toBe("no-store")
      const payload = await response.text()
      expect(payload).not.toContain(task)
      expect(payload).not.toContain(remoteMarker)
      expect(decodeSnapshot(JSON.parse(payload)).state).toBe("unavailable")

      expect(requests).toHaveLength(1)
      const [outbound] = requests
      expect(outbound.url).toBe(`https://api.github.com/repos/${repository}/pulls/${expected.pullNumber}`)
      expect(outbound.method).toBe("GET")
      expect(outbound.body ?? null).toBeNull()
      expect(outbound.headers.has("authorization")).toBe(false)
      expect(JSON.stringify([...outbound.headers])).not.toContain(task)

      const verified = await inspect(server.url, run.runId, { ...expected, pullNumber: 24 })
      expect(verified.status).toBe(200)
      const snapshot = decodeSnapshot(await verified.json())
      expect(snapshot).toMatchObject({
        state: "passed",
        headSha: expected.headSha,
        pullUrl: `https://github.com/${repository}/pull/24`,
      })
      expect(snapshot.findings).toHaveLength(4)
      expect(snapshot.findings.every(({ state }) => state === "passed")).toBe(true)
      expect(requests.some(({ url }) => new URL(url).pathname === `/repos/${repository}/pulls/24/files`)).toBe(true)
      expect(requests.slice(1).every(({ url, body }) => !url.includes(task) && body == null)).toBe(true)
    } finally {
      await server.stop(true)
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
