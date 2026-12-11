import { WorkflowRepository, WorkflowRun, WorkflowRunPage } from "@opencode/schema/efp-workflow"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"
import type { CodeReceipt } from "./code-receipt"

const origin = "http://127.0.0.1:4176"

/** Runs fixture-only Git commands with a predictable identity and branch. */
function git(root: string, ...args: string[]) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  }
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=EFP Test",
      "-c",
      "user.email=efp@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      `core.hooksPath=${join(root, ".efp-no-hooks")}`,
      "-C",
      root,
      ...args,
    ],
    { env },
  )

  if (result.exitCode !== 0) throw new Error(result.stderr.toString())

  return result.stdout.toString().trim()
}

test("prepares a single feature branch from develop while another branch is checked out", async () => {
  const root = await mkdtemp(join(tmpdir(), "efp-prepare-"))
  const server = startWorkflowServer(0, undefined, {
    repoRoot: root, gitBaseBranch: "develop", webOrigin: origin, dbPath: ":memory:",
  })
  try {
    git(root, "init", "--template=", "-b", "develop")
    git(root, "commit", "--allow-empty", "-m", "development base")
    const baseRevision = git(root, "rev-parse", "HEAD")
    git(root, "switch", "-c", "feature/existing")
    git(root, "commit", "--allow-empty", "-m", "unrelated work")
    const originalHead = git(root, "rev-parse", "HEAD")
    const repository = Schema.decodeUnknownSync(WorkflowRepository)(
      await (await fetch(new URL("/api/efp/repository", server.url))).json(),
    )
    expect(repository).toMatchObject({ branch: "develop", baseRevision })
    const input = {
      repoId: repository.repoId, expectedBaseRevision: baseRevision, requestId: "prepare-test", task: "A local test",
    }
    const post = (body = input) => fetch(new URL("/api/efp/runs", server.url), {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
    })
    const response = await post()
    const payload = await response.json()
    expect({ status: response.status, payload }).toMatchObject({ status: 201, payload: { baseRevision } })
    const run = Schema.decodeUnknownSync(WorkflowRun)(payload)
    expect(run.branch).toMatch(/^feature\/workflow_[a-f0-9]+$/)
    expect(git(root, "rev-parse", "refs/heads/" + run.branch)).toBe(baseRevision)
    expect(await (await post()).json()).toEqual(run)
    expect(git(root, "branch", "--show-current")).toBe("feature/existing")
    expect(git(root, "rev-parse", "HEAD")).toBe(originalHead)
    expect(git(root, "status", "--porcelain")).toBe("")
    const refs = git(root, "for-each-ref", "--format=%(refname)", "refs/heads/feature")
    git(root, "update-ref", "refs/heads/develop", originalHead)
    const stale = await post({ ...input, requestId: "stale-prepare" })
    expect(stale.status).toBe(409)
    expect(git(root, "for-each-ref", "--format=%(refname)", "refs/heads/feature")).toBe(refs)
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test("accepts one Git-pinned run per request and leaves refs and checkout intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "efp-git-"))
  const server = startWorkflowServer(0, undefined, { repoRoot: root, webOrigin: origin, dbPath: ":memory:" })
  const context = new URL("/api/efp/repository", server.url)
  const runs = new URL("/api/efp/runs", server.url)

  try {
    expect(await (await fetch(context)).json()).toEqual({ code: "repo-not-available" })
    git(root, "init", "--template=", "-b", "develop")
    expect(await (await fetch(context)).json()).toEqual({ code: "head-unborn" })
    git(root, "commit", "--allow-empty", "-m", "base")
    const revision = git(root, "rev-parse", "HEAD")
    const snapshot = Schema.decodeUnknownSync(WorkflowRepository)(await (await fetch(context)).json())
    expect(snapshot).toMatchObject({ branch: "develop", baseRevision: revision })
    const request = {
      repoId: snapshot.repoId,
      expectedBaseRevision: revision,
      requestId: "test-request",
      task: "Implement a fixture.",
    }
    const post = (body: object, from = origin) =>
      fetch(runs, {
        method: "POST",
        headers: { "content-type": "application/json", origin: from },
        body: JSON.stringify(body),
      })
    expect((await post(request, "https://example.test")).status).toBe(403)
    expect(
      (
        await fetch(runs, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        })
      ).status,
    ).toBe(403)
    expect((await post({ ...request, root })).status).toBe(400)
    const before = git(root, "for-each-ref", "--format=%(refname) %(objectname)")
    const [first, duplicate] = await Promise.all([post(request), post(request)])

    expect(first.status).toBe(201)
    expect(duplicate.status).toBe(201)
    const accepted = Schema.decodeUnknownSync(WorkflowRun)(await first.json())
    expect(accepted).toMatchObject({ status: "accepted", branch: "develop", baseRevision: revision })
    expect(accepted.runId).toBeString()
    expect(await duplicate.json()).toEqual(accepted)
    expect(await (await post({ ...request, task: "Different task" })).json()).toEqual({ code: "request-conflict" })
    expect(git(root, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(before)
    expect(git(root, "status", "--porcelain")).toBe("")

    git(root, "commit", "--allow-empty", "-m", "move head")
    const stale = await post({ ...request, requestId: "another-request" })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ code: "revision-changed", currentRevision: git(root, "rev-parse", "HEAD") })
    expect(await (await post(request)).json()).toEqual(accepted)
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test("supports a new attempt on the latest develop and persists its eligible parent", async () => {
  const tmp = await realpath(tmpdir())
  const fixture = await mkdtemp(join(tmp, "efp-retry-"))
  const root = join(fixture, "workspace")
  const foreign = join(fixture, "foreign")
  const dbPath = join(fixture, "workflow.sqlite")
  let server: ReturnType<typeof startWorkflowServer> | undefined
  let providerCalls = 0
  try {
    for (const repo of [root, foreign]) {
      await mkdir(repo)
      git(repo, "init", "--template=", "-b", "develop")
      git(repo, "commit", "--allow-empty", "-m", "admitted revision")
    }

    const oldRevision = git(root, "rev-parse", "HEAD")
    git(root, "commit", "--allow-empty", "-m", "new develop revision")
    const revision = git(root, "rev-parse", "HEAD")
    git(root, "switch", "-c", "feature/current")
    git(root, "commit", "--allow-empty", "-m", "developer checkout")
    const checkout = git(root, "rev-parse", "HEAD")
    const repoId = createHash("sha256").update(await realpath(root)).digest("hex")
    const foreignId = createHash("sha256").update(await realpath(foreign)).digest("hex")
    const failed: CodeReceipt = { status: "failed", failure: "execution-failed", changedPaths: [] }
    const checked: CodeReceipt = { status: "succeeded", review: "accepted", check: "passed", changedPaths: ["fixture.ts"] }
    const saveReceipts = (db: Database) => {
      const completed = db.query("INSERT INTO efp_code_execution_v1 (run_id, receipt) VALUES (?, ?)")
      completed.run("failed-parent", JSON.stringify(failed))
      completed.run("foreign-parent", JSON.stringify(failed))
      completed.run("running-parent", JSON.stringify({ status: "running", startedAt: Date.now(), changedPaths: [] }))
      completed.run("expired-parent", JSON.stringify({ status: "running", startedAt: 1, changedPaths: [] }))
      completed.run("accepted-parent", JSON.stringify({ ...checked, humanReview: { decision: "accept", decidedAt: 2 } }))
      completed.run("changes-parent", JSON.stringify({
        ...checked, humanReview: { decision: "request-changes", decidedAt: 2, comment: "Add a keyboard test." },
      }))
    }

    // Seed the previous SQLite schema before the service opens the file.
    {
      using db = new Database(dbPath)
      db.exec(`
       CREATE TABLE efp_runs_v1 (
         seq INTEGER PRIMARY KEY, repo_id TEXT NOT NULL, request_id TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE,
         branch TEXT, base_revision TEXT NOT NULL, task TEXT NOT NULL, search_text TEXT NOT NULL,
         created_at INTEGER NOT NULL, status TEXT NOT NULL, UNIQUE (repo_id, request_id)
       );
       CREATE TABLE efp_code_execution_v1 (run_id TEXT PRIMARY KEY NOT NULL, receipt TEXT NOT NULL);
      `)
      const run = db.query(`
        INSERT INTO efp_runs_v1 (repo_id, request_id, run_id, branch, base_revision, task, search_text, created_at, status)
        VALUES (?, ?, ?, 'develop', ?, 'Fix the fixture', 'fix the fixture', 1, 'accepted')
      `)
      for (const id of ["failed-parent", "foreign-parent", "running-parent", "expired-parent", "accepted-parent",
        "changes-parent", "pending-parent"]) {
        run.run(id === "foreign-parent" ? foreignId : repoId, "fixture-" + id, id, oldRevision)
      }
      saveReceipts(db)
    }

    const launch = () => startWorkflowServer(0, undefined, {
      repoRoot: root, webOrigin: origin, dbPath, gitBaseBranch: "develop",
      providerConfig: {
        provider: "fixture", endpoint: "https://provider.example.test/v1/chat/completions",
        model: "fixture-model", key: Redacted.make("fixture-only"),
      },
      providerOptions: {
        fetch: async () => {
          providerCalls++
          throw new Error("Admission must not call the provider")
        },
      },
    })
    server = launch()
    const snapshot = Schema.decodeUnknownSync(WorkflowRepository)(
      await (await fetch(new URL("/api/efp/repository", server.url))).json(),
    )
    expect(snapshot).toMatchObject({ repoId, baseRevision: revision, branch: "develop" })
    const post = (body: object) => {
      if (!server) throw new Error("Missing test server")
      return fetch(new URL("/api/efp/runs", server.url), {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
      })
    }
    const read = async (path: string) => {
      if (!server) throw new Error("Missing test server")
      const result = await fetch(new URL(path, server.url), { headers: { "x-efp-client": "workflow" } })
      expect(result.status).toBe(200)
      return result.json()
    }
    const decodeRun = Schema.decodeUnknownSync(WorkflowRun)
    expect(await read("/api/efp/runs/failed-parent")).not.toHaveProperty("retryOf")
    expect(await read("/api/efp/runs/expired-parent/code-execution")).toMatchObject({
      status: "failed", failure: "interrupted", retryAllowed: false,
    })
    const base = { repoId, expectedBaseRevision: revision, task: "Fix the fixture", requestId: "retry-fixture" }
    const refs = git(root, "for-each-ref", "--format=%(refname)")

    for (const parent of ["foreign-parent", "unknown-parent"]) {
      const response = await post({ ...base, retryOf: parent })
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ code: "run-not-found" })
    }
    for (const parent of ["running-parent", "expired-parent", "accepted-parent", "pending-parent"]) {
      const response = await post({ ...base, retryOf: parent })
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ code: "invalid-transition" })
    }
    expect((await post({ ...base, retryOf: "../folder" })).status).toBe(400)
    expect(git(root, "for-each-ref", "--format=%(refname)")).toBe(refs)

    const input = { ...base, retryOf: "failed-parent" }
    const [first, replay] = await Promise.all([post(input), post(input)])
    expect(first.status).toBe(201)
    expect(replay.status).toBe(201)
    const run = decodeRun(await first.json())
    expect(await replay.json()).toEqual(run)
    expect(run).toMatchObject({ retryOf: "failed-parent", baseRevision: revision, status: "accepted" })
    expect(run.runId).not.toBe("failed-parent")
    expect(run.branch).toMatch(/^feature\/workflow_[a-f0-9]+$/)
    expect(git(root, "rev-parse", "refs/heads/" + run.branch)).toBe(revision)
    expect(git(root, "rev-parse", "HEAD")).toBe(checkout)
    expect(git(root, "status", "--porcelain")).toBe("")
    for (const mismatch of [base, { ...base, retryOf: "changes-parent" }]) {
      const response = await post(mismatch)
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ code: "request-conflict" })
    }

    const other = await post({ ...base, requestId: "new-review-attempt", retryOf: "changes-parent" })
    expect(other.status).toBe(201)
    const revised = decodeRun(await other.json())
    expect(revised.retryOf).toBe("changes-parent")
    expect(revised.branch).not.toBe(run.branch)

    await server.stop(true)
    server = launch()
    expect(await read("/api/efp/runs/" + run.runId)).toEqual(run)
    expect(await read("/api/efp/runs/failed-parent")).not.toHaveProperty("retryOf")
    const page = Schema.decodeUnknownSync(WorkflowRunPage)(await read("/api/efp/runs"))
    expect(page.items.slice(0, 2)).toEqual([revised, run])
    expect(await (await post(input)).json()).toEqual(run)
    expect(providerCalls).toBe(0)
  } finally {
    await server?.stop(true)
    if (fixture.startsWith(join(tmp, "efp-retry-")) && await realpath(fixture) === fixture)
      await rm(fixture, { recursive: true, force: true, maxRetries: 3 })
  }
}, 25_000)
