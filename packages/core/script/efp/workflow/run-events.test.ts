import {
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunCommandResult,
  WorkflowRunEventPage,
  WorkflowRunPage,
  type WorkflowRunCommand,
} from "@opencode/schema/efp-workflow"
import { Database } from "bun:sqlite"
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
const decodeHistory = Schema.decodeUnknownSync(WorkflowRunPage)
const decodeEvents = Schema.decodeUnknownSync(WorkflowRunEventPage)
const decodeCommandResult = Schema.decodeUnknownSync(WorkflowRunCommandResult)

/** Provides a real Git worktree and a separate temporary SQLite file. */
async function withFixture(check: (repo: string, dbPath: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "efp-events-"))
  try {
    const repo = join(root, "repo")
    await mkdir(repo)
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    }
    for (const args of [
      ["init", "--template=", "-b", "develop"],
      ["commit", "--allow-empty", "-m", "event test base"],
    ]) {
      const result = Bun.spawnSync(
        [
          "git",
          "-C",
          repo,
          "-c",
          "user.name=EFP Events Test",
          "-c",
          "user.email=efp@example.test",
          "-c",
          "commit.gpgsign=false",
          "-c",
          `core.hooksPath=${join(root, "no-hooks")}`,
          ...args,
        ],
        { env },
      )
      if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    }
    await check(repo, join(root, "events.sqlite"))
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

/** Closes the HTTP and database runtime before the next phase or direct SQLite inspection. */
async function withServer<T>(repoRoot: string, dbPath: string, check: (url: URL) => Promise<T>) {
  const server = startWorkflowServer(0, undefined, { repoRoot, webOrigin: origin, dbPath })
  try {
    return await check(server.url)
  } finally {
    await server.stop(true)
  }
}

async function repoContext(url: URL) {
  const response = await fetch(new URL("/api/efp/repository", url), { headers: clientHeaders })
  expect(response.status).toBe(200)
  return decodeRepository(await response.json())
}

async function admit(url: URL, requestId = "admit-run") {
  const { repoId, baseRevision } = await repoContext(url)
  const response = await fetch(new URL("/api/efp/runs", url), {
    method: "POST",
    headers: commandHeaders,
    body: JSON.stringify({ repoId, expectedBaseRevision: baseRevision, requestId, task: "Verify event journal" }),
  })
  expect(response.status).toBe(201)
  return decodeRun(await response.json())
}

async function events(url: URL, runId: string, query = "limit=20&after=0") {
  const response = await fetch(new URL(`/api/efp/runs/${runId}/events?${query}`, url), { headers: clientHeaders })
  expect(response.status).toBe(200)
  return decodeEvents(await response.json())
}

function command(url: URL, runId: string, input: WorkflowRunCommand, headers: RequestInit["headers"] = commandHeaders) {
  return fetch(new URL(`/api/efp/runs/${runId}/commands`, url), {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  })
}

async function apply(url: URL, runId: string, input: WorkflowRunCommand) {
  const response = await command(url, runId, input)
  expect(response.status).toBe(200)
  return decodeCommandResult(await response.json())
}

async function failure(response: Response, status: number, code: string) {
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ code })
}

test("records ordered transitions, rejects stale commands and replays original receipts after restart", async () => {
  await withFixture(async (repo, dbPath) => {
    const first = await withServer(repo, dbPath, async (url) => {
      const run = await admit(url)
      const eventPath = `/api/efp/runs/${run.runId}/events`
      const acceptedEvent = {
        runId: run.runId,
        sequence: 1,
        type: "run.accepted" as const,
        revision: run.baseRevision,
        occurredAt: run.createdAt,
      }
      expect(await events(url, run.runId)).toEqual({ items: [acceptedEvent], nextAfter: null })
      const stop = { command: "stop", requestId: "stop-once", expectedSequence: 1 } as const
      await failure(await fetch(new URL(eventPath, url)), 403, "invalid-origin")
      await failure(
        await command(url, run.runId, stop, { ...commandHeaders, origin: "https://example.test" }),
        403,
        "invalid-origin",
      )
      await failure(
        await command(url, run.runId, stop, { origin, "content-type": "application/json" }),
        403,
        "invalid-origin",
      )
      await failure(
        await fetch(new URL("/api/efp/runs/unknown-run/events", url), { headers: clientHeaders }),
        404,
        "run-not-found",
      )
      await failure(await command(url, "unknown-run", stop), 404, "run-not-found")
      await failure(await command(url, run.runId, { ...stop, expectedSequence: 2 }), 409, "sequence-changed")
      await failure(await command(url, run.runId, { ...stop, command: "resume" }), 409, "invalid-transition")
      const [stopped, duplicate] = await Promise.all([apply(url, run.runId, stop), apply(url, run.runId, stop)])
      expect(duplicate).toEqual(stopped)
      expect(stopped.run).toEqual({ ...run, status: "stopped" })
      expect(stopped.event).toMatchObject({
        runId: run.runId,
        sequence: 2,
        type: "run.stopped",
        revision: run.baseRevision,
      })
      const history = await fetch(new URL("/api/efp/runs", url), { headers: clientHeaders })
      expect(history.status).toBe(200)
      expect(decodeHistory(await history.json()).items).toEqual([stopped.run])
      return { run, stop, stopped, acceptedEvent }
    })

    await withServer(repo, dbPath, async (url) => {
      const { run, stop, stopped, acceptedEvent } = first
      const detail = await fetch(new URL(`/api/efp/runs/${run.runId}`, url), { headers: clientHeaders })
      expect(detail.status).toBe(200)
      expect(decodeRun(await detail.json())).toEqual(stopped.run)
      const resume = { command: "resume", requestId: "resume-once", expectedSequence: 2 } as const
      await failure(await command(url, run.runId, { ...resume, requestId: stop.requestId }), 409, "request-conflict")
      const resumed = await apply(url, run.runId, resume)
      expect(resumed.run).toEqual(run)
      expect(resumed.event).toMatchObject({
        runId: run.runId,
        sequence: 3,
        type: "run.resumed",
        revision: run.baseRevision,
      })
      expect(await apply(url, run.runId, stop)).toEqual(stopped)
      expect(await events(url, run.runId, "limit=2&after=0")).toEqual({
        items: [acceptedEvent, stopped.event],
        nextAfter: 2,
      })
      expect(await events(url, run.runId, "limit=2&after=2")).toEqual({ items: [resumed.event], nextAfter: null })
    })
  })
}, 25_000)

/** Creates exactly the accepted-run table deployed before the event migration. */
function seedLegacyDatabase(dbPath: string, run: WorkflowRun) {
  using db = new Database(dbPath)
  db.run(`
    CREATE TABLE efp_runs_v1 (
      seq INTEGER PRIMARY KEY,
      repo_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      branch TEXT,
      base_revision TEXT NOT NULL,
      task TEXT NOT NULL,
      search_text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      UNIQUE (repo_id, request_id)
    )
  `)
  db.run(
    `INSERT INTO efp_runs_v1 (
      repo_id, request_id, run_id, branch, base_revision, task, search_text, created_at, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      run.repoId,
      "legacy-request",
      run.runId,
      run.branch,
      run.baseRevision,
      run.task,
      run.task,
      run.createdAt,
      run.status,
    ],
  )
}

test("backfills one accepted event with its original revision and timestamp when opening a legacy database", async () => {
  await withFixture(async (repo, dbPath) => {
    const context = await withServer(repo, ":memory:", repoContext)
    const run = {
      ...context,
      runId: "legacy-run",
      task: "Legacy accepted run",
      createdAt: 1_744_000_000_000,
      status: "accepted",
    } as const
    seedLegacyDatabase(dbPath, run)
    const expected = {
      items: [
        {
          runId: run.runId,
          sequence: 1,
          type: "run.accepted" as const,
          revision: run.baseRevision,
          occurredAt: run.createdAt,
        },
      ],
      nextAfter: null,
    }
    await withServer(repo, dbPath, async (url) => expect(await events(url, run.runId)).toEqual(expected))
    await withServer(repo, dbPath, async (url) => expect(await events(url, run.runId)).toEqual(expected))
  })
}, 25_000)

test("rolls back the event and receipt if updating the run fails, including after a restart", async () => {
  await withFixture(async (repo, dbPath) => {
    const run = await withServer(repo, dbPath, (url) => admit(url))
    {
      using db = new Database(dbPath, { create: false })
      db.run(`
        CREATE TRIGGER reject_test_stop BEFORE UPDATE OF status ON efp_runs_v1
        WHEN NEW.status = 'stopped' BEGIN
          SELECT RAISE(ABORT, 'fixture rejects the run update');
        END
      `)
    }
    const stop = { command: "stop", requestId: "retry-after-rollback", expectedSequence: 1 } as const
    await withServer(repo, dbPath, async (url) => {
      await failure(await command(url, run.runId, stop), 503, "service-unavailable")
    })
    {
      using db = new Database(dbPath, { create: false })
      db.run("DROP TRIGGER reject_test_stop")
    }
    await withServer(repo, dbPath, async (url) => {
      const detail = await fetch(new URL(`/api/efp/runs/${run.runId}`, url), { headers: clientHeaders })
      expect(detail.status).toBe(200)
      expect(decodeRun(await detail.json())).toEqual(run)
      const before = await events(url, run.runId)
      expect(before.items.map((event) => [event.sequence, event.type])).toEqual([[1, "run.accepted"]])
      const stopped = await apply(url, run.runId, stop)
      expect(stopped.run.status).toBe("stopped")
      expect(stopped.event.sequence).toBe(2)
      expect((await events(url, run.runId)).items).toEqual([...before.items, stopped.event])
    })
  })
}, 25_000)
