import {
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunClarification,
  WorkflowRunCommandResult,
  WorkflowRunEventPage,
  type WorkflowRunCommand,
} from "@opencode/schema/efp-workflow"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"

const origin = "http://127.0.0.1:4176"
const clientHeaders = { "X-EFP-Client": "workflow" }
const commandHeaders = { ...clientHeaders, origin, "content-type": "application/json" }
const ambiguousTask = "Сделай с этим что-нибудь"
const answerText = "Синтетическое уточнение 4821: проверь тесты компонента."
const decodeRepository = Schema.decodeUnknownSync(WorkflowRepository)
const decodeRun = Schema.decodeUnknownSync(WorkflowRun)
const decodeClarification = Schema.decodeUnknownSync(WorkflowRunClarification, { onExcessProperty: "error" })
const decodeReceipt = Schema.decodeUnknownSync(WorkflowRunCommandResult, { onExcessProperty: "error" })
const decodeEvents = Schema.decodeUnknownSync(WorkflowRunEventPage, { onExcessProperty: "error" })

/** Runs only the fixture's Git commands without reading the user's Git configuration. */
function git(repo: string, ...args: string[]) {
  const toolEnv = Object.fromEntries(
    ["PATH", "SystemRoot", "WINDIR", "PATHEXT", "TEMP", "TMP", "TMPDIR"].map((key) => [key, process.env[key]]),
  )
  const result = Bun.spawnSync(
    [
      "git",
      "-C",
      repo,
      "-c",
      "user.name=EFP Clarification Test",
      "-c",
      "user.email=efp@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      `core.hooksPath=${join(repo, ".no-hooks")}`,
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
  return result.stdout.toString()
}

/** Creates an isolated worktree and one SQLite path that may outlive multiple server instances. */
async function withFixture(check: (repo: string, dbPath: string, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "efp-clarification-"))
  try {
    const repo = await fixtureRepo(root, "workflow")
    await check(repo, join(root, "recovery.sqlite"), root)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

/** Makes an empty committed worktree without remotes or hooks. */
async function fixtureRepo(root: string, name: string) {
  const repo = join(root, name)
  await mkdir(repo)
  git(repo, "init", "--template=", "-b", "develop")
  git(repo, "commit", "--allow-empty", "-m", "EFP clarification test base")
  return repo
}

/** Starts the normal server with a model transport that can only reject unexpected calls. */
async function withServer<T>(repoRoot: string, dbPath: string, check: (url: URL) => Promise<T>) {
  let outboundCalls = 0
  const server = startWorkflowServer(0, undefined, {
    repoRoot,
    webOrigin: origin,
    dbPath,
    providerConfig: {
      provider: "fixture",
      model: "fixture/never-called",
      endpoint: "https://provider.example.test/v1/chat/completions",
      key: Redacted.make("synthetic-no-key"),
    },
    providerOptions: {
      fetch: async () => {
        outboundCalls++
        throw new Error("Clarification must not call a model")
      },
    },
  })
  try {
    const result = await check(server.url)
    expect(outboundCalls).toBe(0)
    return result
  } finally {
    await server.stop(true)
  }
}

/** Admits a task on the fixture worktree's pinned mainline revision. */
async function admit(url: URL, task = ambiguousTask, requestId = "admit-clarification") {
  const context = await fetch(new URL("/api/efp/repository", url), { headers: clientHeaders })
  expect(context.status).toBe(200)
  const { repoId, baseRevision } = decodeRepository(await context.json())
  const response = await fetch(new URL("/api/efp/runs", url), {
    method: "POST",
    headers: commandHeaders,
    body: JSON.stringify({ repoId, expectedBaseRevision: baseRevision, requestId, task }),
  })
  expect(response.status).toBe(201)
  return decodeRun(await response.json())
}

/** Reads the dedicated private checkpoint representation and its cache boundary. */
async function clarification(url: URL, runId: string) {
  const response = await fetch(new URL(`/api/efp/runs/${runId}/clarification`, url), { headers: clientHeaders })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  return decodeClarification(await response.json())
}

/** Sends a command through the same HTTP route used by the browser. */
function command(url: URL, runId: string, input: WorkflowRunCommand, headers: RequestInit["headers"] = commandHeaders) {
  return fetch(new URL(`/api/efp/runs/${runId}/commands`, url), {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  })
}

/** Parses the receipt and ensures it does not expose private answer content. */
async function apply(url: URL, runId: string, input: WorkflowRunCommand) {
  const response = await command(url, runId, input)
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  expect(JSON.stringify(body)).not.toContain(answerText)
  return decodeReceipt(body)
}

/** Checks a safe typed failure envelope. */
async function failure(response: Response, status: number, code: string) {
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ code })
}

test("keeps the question and original receipts through restarts, stop, resume and answer", async () => {
  await withFixture(async (repo, dbPath) => {
    const initialRefs = git(repo, "show-ref", "--head")
    const initialWorktree = git(repo, "status", "--porcelain")
    const ask = { command: "ask-clarification", requestId: "ask", expectedSequence: 1 } as const
    const stop = { command: "stop", requestId: "stop-while-awaiting", expectedSequence: 2 } as const
    const resume = { command: "resume", requestId: "resume-while-awaiting", expectedSequence: 3 } as const

    const initial = await withServer(repo, dbPath, async (url) => {
      const run = await admit(url)
      expect(await clarification(url, run.runId)).toEqual({
        runId: run.runId,
        status: "accepted",
        asOfSequence: 1,
        canRequestClarification: true,
        checkpoint: null,
      })
      const [asked, duplicate] = await Promise.all([apply(url, run.runId, ask), apply(url, run.runId, ask)])
      expect(duplicate).toEqual(asked)
      expect(asked.run).toEqual({ ...run, status: "awaiting-input" })
      expect(asked.event).toMatchObject({
        runId: run.runId,
        sequence: 2,
        revision: run.baseRevision,
        type: "run.clarification.requested",
      })
      const askedSnapshot = await clarification(url, run.runId)
      expect(askedSnapshot).toMatchObject({ status: "awaiting-input", asOfSequence: 2, canRequestClarification: false })
      const checkpoint = askedSnapshot.checkpoint
      if (!checkpoint) throw new Error("Expected the requested clarification")
      expect(checkpoint).toMatchObject({
        schemaVersion: 1,
        reason: "task-ambiguous",
        requestedSequence: 2,
        requestedAt: asked.event.occurredAt,
        answer: null,
      })
      expect(checkpoint.question.trim().length).toBeGreaterThan(0)
      const stopped = await apply(url, run.runId, stop)
      expect(stopped.run.status).toBe("stopped")
      expect(stopped.event.sequence).toBe(3)
      return { run, asked, stopped, checkpoint }
    })

    const completed = await withServer(repo, dbPath, async (url) => {
      const { run, asked, stopped, checkpoint } = initial
      expect(await clarification(url, run.runId)).toMatchObject({
        status: "stopped",
        asOfSequence: 3,
        checkpoint,
      })
      const answer = {
        command: "answer-clarification",
        requestId: "answer",
        expectedSequence: 4,
        checkpointId: checkpoint.checkpointId,
        answer: answerText,
      } as const
      await failure(await command(url, run.runId, { ...answer, expectedSequence: 3 }), 409, "invalid-transition")
      const resumed = await apply(url, run.runId, resume)
      expect(resumed.run).toEqual(asked.run)
      expect(resumed.event).toMatchObject({ type: "run.resumed", sequence: 4, revision: run.baseRevision })
      expect(await clarification(url, run.runId)).toMatchObject({
        status: "awaiting-input",
        asOfSequence: 4,
        checkpoint,
      })
      await failure(await command(url, run.runId, { ...answer, expectedSequence: 3 }), 409, "sequence-changed")
      await failure(
        await command(url, run.runId, { ...answer, checkpointId: "wrong-checkpoint" }),
        409,
        "invalid-transition",
      )
      const answered = await apply(url, run.runId, answer)
      expect(answered.run).toEqual(run)
      expect(answered.event).toMatchObject({
        type: "run.clarification.answered",
        sequence: 5,
        revision: run.baseRevision,
      })
      expect(await apply(url, run.runId, ask)).toEqual(asked)
      expect(await apply(url, run.runId, stop)).toEqual(stopped)
      expect(await apply(url, run.runId, resume)).toEqual(resumed)
      return { answer, answered, resumed }
    })

    await withServer(repo, dbPath, async (url) => {
      const { run, checkpoint } = initial
      const { answer, answered, resumed } = completed
      expect(await clarification(url, run.runId)).toEqual({
        runId: run.runId,
        status: "accepted",
        asOfSequence: 5,
        canRequestClarification: false,
        checkpoint: {
          ...checkpoint,
          answer: { text: answerText, sequence: 5, answeredAt: answered.event.occurredAt },
        },
      })
      await failure(await command(url, run.runId, { ...answer, answer: "Changed answer" }), 409, "request-conflict")
      expect(await apply(url, run.runId, resume)).toEqual(resumed)
      expect(await apply(url, run.runId, answer)).toEqual(answered)
      const stoppedAgain = await apply(url, run.runId, {
        command: "stop",
        requestId: "stop-after-answer",
        expectedSequence: 5,
      })
      expect(stoppedAgain.run.status).toBe("stopped")
      expect(await apply(url, run.runId, answer)).toEqual(answered)

      const journal = await fetch(new URL(`/api/efp/runs/${run.runId}/events`, url), { headers: clientHeaders })
      expect(journal.status).toBe(200)
      const body: unknown = await journal.json()
      expect(JSON.stringify(body)).not.toContain(answerText)
      expect(JSON.stringify(body)).not.toContain(checkpoint.question)
      expect(decodeEvents(body).items.map(({ sequence, type, revision }) => [sequence, type, revision])).toEqual([
        [1, "run.accepted", run.baseRevision],
        [2, "run.clarification.requested", run.baseRevision],
        [3, "run.stopped", run.baseRevision],
        [4, "run.resumed", run.baseRevision],
        [5, "run.clarification.answered", run.baseRevision],
        [6, "run.stopped", run.baseRevision],
      ])
      const report = await fetch(new URL(`/api/efp/runs/${run.runId}/report`, url), { headers: clientHeaders })
      expect(report.status).toBe(200)
      const reportText = await report.text()
      expect(reportText).not.toContain(answerText)
      expect(reportText).not.toContain(checkpoint.question)
    })

    expect(git(repo, "show-ref", "--head")).toBe(initialRefs)
    expect(git(repo, "status", "--porcelain")).toBe(initialWorktree)
  })
}, 25_000)

test("rejects foreign clients, repositories and invalid or ineligible clarification requests", async () => {
  await withFixture(async (repo, dbPath, root) => {
    const ask = { command: "ask-clarification", requestId: "ask", expectedSequence: 1 } as const
    const run = await withServer(repo, dbPath, async (url) => {
      const ambiguous = await admit(url)
      await failure(await fetch(new URL(`/api/efp/runs/${ambiguous.runId}/clarification`, url)), 403, "invalid-origin")
      await failure(
        await command(url, ambiguous.runId, ask, { ...commandHeaders, origin: "https://foreign.example.test" }),
        403,
        "invalid-origin",
      )
      await failure(
        await command(url, ambiguous.runId, {
          command: "answer-clarification",
          requestId: "empty-answer",
          expectedSequence: 1,
          checkpointId: "no-checkpoint",
          answer: "  ",
        }),
        400,
        "invalid-input",
      )
      const eligibleTasks = ["Исправь тест", "Исправь тест, потом запушь в develop"]
      for (const [index, task] of eligibleTasks.entries()) {
        const run = await admit(url, task, `non-ambiguous-${index}`)
        expect(await clarification(url, run.runId)).toMatchObject({
          status: "accepted",
          canRequestClarification: false,
          checkpoint: null,
        })
        await failure(await command(url, run.runId, ask), 409, "invalid-transition")
      }
      return ambiguous
    })

    const other = await fixtureRepo(root, "other")
    await withServer(other, dbPath, async (url) => {
      const path = `/api/efp/runs/${run.runId}/clarification`
      await failure(await fetch(new URL(path, url), { headers: clientHeaders }), 404, "run-not-found")
      await failure(await command(url, run.runId, ask), 404, "run-not-found")
    })
  })
}, 25_000)

test("rolls back the question, event and request key if the run status cannot be saved", async () => {
  await withFixture(async (repo, dbPath) => {
    const run = await withServer(repo, dbPath, (url) => admit(url))
    const ask = { command: "ask-clarification", requestId: "retry-after-rollback", expectedSequence: 1 } as const
    {
      using db = new Database(dbPath, { create: false })
      db.run(`
        CREATE TRIGGER reject_test_question BEFORE UPDATE OF status ON efp_runs_v1
        WHEN NEW.status = 'awaiting-input' BEGIN
          SELECT RAISE(ABORT, 'fixture rejects the run update');
        END
      `)
    }

    await withServer(repo, dbPath, async (url) => {
      await failure(await command(url, run.runId, ask), 503, "service-unavailable")
    })
    {
      using db = new Database(dbPath, { create: false })
      db.run("DROP TRIGGER reject_test_question")
    }
    await withServer(repo, dbPath, async (url) => {
      expect(await clarification(url, run.runId)).toMatchObject({
        status: "accepted",
        asOfSequence: 1,
        canRequestClarification: true,
        checkpoint: null,
      })
      const receipt = await apply(url, run.runId, ask)
      expect(receipt.event).toMatchObject({ type: "run.clarification.requested", sequence: 2 })
      expect(await clarification(url, run.runId)).toMatchObject({
        status: "awaiting-input",
        asOfSequence: 2,
        checkpoint: { requestedSequence: 2, answer: null },
      })
    })
  })
}, 25_000)
