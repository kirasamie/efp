import {
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunReport,
  type WorkflowRunCommand,
} from "@opencode/schema/efp-workflow"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"

const origin = "http://127.0.0.1:4176"
const clientHeaders = { "X-EFP-Client": "workflow" }
const commandHeaders = { ...clientHeaders, origin, "content-type": "application/json" }
const decodeRepository = Schema.decodeUnknownSync(WorkflowRepository)
const decodeRun = Schema.decodeUnknownSync(WorkflowRun)
const decodeReport = Schema.decodeUnknownSync(WorkflowRunReport, { onExcessProperty: "error" })

/** Runs Git in the test worktree with user configuration, hooks and signing disabled. */
function git(repo: string, ...args: string[]) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  }
  const result = Bun.spawnSync(
    [
      "git",
      "-C",
      repo,
      "-c",
      "user.name=EFP Report Test",
      "-c",
      "user.email=efp@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=" + join(repo, ".git", "report-test-hooks-disabled"),
      ...args,
    ],
    { env },
  )
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

/** Initializes an isolated worktree with a committed HEAD. */
async function createRepository(root: string, name: string) {
  const repo = join(root, name)
  await mkdir(repo)
  git(repo, "init", "--template=", "-b", "develop")
  git(repo, "commit", "--allow-empty", "-m", "EFP report base")
  return repo
}

/** Owns the service lifetime so successive phases can reopen the same SQLite database. */
async function withServer<T>(repoRoot: string, dbPath: string, check: (url: URL) => Promise<T>) {
  const server = startWorkflowServer(0, undefined, { repoRoot, webOrigin: origin, dbPath })
  try {
    return await check(server.url)
  } finally {
    await server.stop(true)
  }
}

/** Admits a new workflow using the revision confirmed by the HTTP repository endpoint. */
async function admit(url: URL) {
  const repository = await fetch(new URL("/api/efp/repository", url), { headers: clientHeaders })
  expect(repository.ok).toBe(true)
  const { repoId, baseRevision } = decodeRepository(await repository.json())
  const response = await fetch(new URL("/api/efp/runs", url), {
    method: "POST",
    headers: commandHeaders,
    body: JSON.stringify({
      repoId,
      expectedBaseRevision: baseRevision,
      requestId: "report-run",
      task: "Verify run report",
    }),
  })
  expect(response.status).toBe(201)
  return decodeRun(await response.json())
}

/** Sends a sequenced workflow control command through its public HTTP route. */
async function command(url: URL, runId: string, input: WorkflowRunCommand) {
  const response = await fetch(new URL("/api/efp/runs/" + runId + "/commands", url), {
    method: "POST",
    headers: commandHeaders,
    body: JSON.stringify(input),
  })
  expect(response.status).toBe(200)
  await response.json()
}

/** Reads the no-store report using the workflow client boundary. */
async function report(url: URL, runId: string) {
  const response = await fetch(new URL("/api/efp/runs/" + runId + "/report", url), { headers: clientHeaders })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  return decodeReport(await response.json())
}

test("reports the pinned admission, latest control state and unknown usage after reopening SQLite", async () => {
  const root = await mkdtemp(join(tmpdir(), "efp-report-"))
  try {
    const repo = await createRepository(root, "workflow")
    const dbPath = join(root, "runs.sqlite")
    const admitted = await withServer(repo, dbPath, async (url) => {
      const run = await admit(url)
      const expected = {
        runId: run.runId,
        baseRevision: run.baseRevision,
        status: "accepted",
        asOfSequence: 1,
        admission: {
          runId: run.runId,
          sequence: 1,
          type: "run.accepted",
          revision: run.baseRevision,
          occurredAt: run.createdAt,
        },
        outcome: "unverified",
        roles: [],
        criteria: [],
        usage: { knownTokens: null, measuredAttempts: 0, totalAttempts: 0 },
        providerAttempts: [],
      } satisfies WorkflowRunReport
      expect(await report(url, run.runId)).toEqual(expected)
      await command(url, run.runId, { command: "stop", requestId: "stop-report-run", expectedSequence: 1 })
      expect(await report(url, run.runId)).toEqual({ ...expected, status: "stopped", asOfSequence: 2 })
      return expected
    })

    git(repo, "commit", "--allow-empty", "-m", "Move HEAD after workflow acceptance")
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(admitted.baseRevision)
    await withServer(repo, dbPath, async (url) => {
      await command(url, admitted.runId, { command: "resume", requestId: "resume-report-run", expectedSequence: 2 })
      expect(await report(url, admitted.runId)).toEqual({ ...admitted, asOfSequence: 3 })

      const withoutHeader = await fetch(new URL("/api/efp/runs/" + admitted.runId + "/report", url))
      expect(withoutHeader.status).toBe(403)
      expect(await withoutHeader.json()).toEqual({ code: "invalid-origin" })

      const missing = await fetch(new URL("/api/efp/runs/nonexistent-run/report", url), { headers: clientHeaders })
      expect(missing.status).toBe(404)
      expect(await missing.json()).toEqual({ code: "run-not-found" })
    })

    const foreignRepo = await createRepository(root, "foreign")
    await withServer(foreignRepo, dbPath, async (url) => {
      const response = await fetch(new URL("/api/efp/runs/" + admitted.runId + "/report", url), {
        headers: clientHeaders,
      })
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ code: "run-not-found" })
    })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 25_000)
