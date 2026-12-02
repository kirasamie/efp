import { WorkflowRepository, WorkflowRun, WorkflowRunPage, type StartWorkflow } from "@opencode/schema/efp-workflow"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"

const origin = "http://127.0.0.1:4176"
const clientHeaders = { "X-EFP-Client": "workflow" }
const decodeRepository = Schema.decodeUnknownSync(WorkflowRepository)
const decodeRun = Schema.decodeUnknownSync(WorkflowRun)
const decodePage = Schema.decodeUnknownSync(WorkflowRunPage)

/** Runs local Git against a disposable fixture with signing and hooks disabled. */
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
      "user.name=EFP History Test",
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
}

/** Creates a disposable directory and removes it after the HTTP fixture closes. */
async function withFixture(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "efp-history-"))
  try {
    await check(root)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function initRepo(root: string, name: string) {
  const repo = join(root, name)
  await mkdir(repo)
  git(repo, "init", "--template=", "-b", "develop")
  git(repo, "commit", "--allow-empty", "-m", "base")
  return repo
}

/** Exercises the public HTTP routes and closes the runtime and DB before a restart. */
async function withServer<T>(repoRoot: string, dbPath: string, check: (url: URL) => Promise<T>) {
  const server = startWorkflowServer(0, undefined, { repoRoot, webOrigin: origin, dbPath })
  try {
    return await check(server.url)
  } finally {
    await server.stop(true)
  }
}

async function repository(url: URL) {
  const response = await fetch(new URL("/api/efp/repository", url), { headers: clientHeaders })
  expect(response.status).toBe(200)
  return decodeRepository(await response.json())
}

/** Submits an admitted-run request through the same HTTP boundary as the browser. */
async function admit(url: URL, input: StartWorkflow) {
  const response = await fetch(new URL("/api/efp/runs", url), {
    method: "POST",
    headers: { ...clientHeaders, "content-type": "application/json", origin },
    body: JSON.stringify(input),
  })
  expect(response.status).toBe(201)
  return decodeRun(await response.json())
}

async function list(url: URL, parameters: Record<string, string> = {}) {
  const endpoint = new URL("/api/efp/runs", url)
  const { q, ...options } = parameters
  endpoint.search = new URLSearchParams(options).toString()
  const headers = q ? { ...clientHeaders, "X-EFP-Query": encodeURIComponent(q) } : clientHeaders
  const response = await fetch(endpoint, { headers })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  return decodePage(await response.json())
}

test("persists one concurrent admission across a restart and a Git HEAD change", async () => {
  await withFixture(async (root) => {
    const repo = await initRepo(root, "first")
    const db = join(root, "history.sqlite")
    const { input, accepted } = await withServer(repo, db, async (url) => {
      const { repoId, baseRevision } = await repository(url)
      const input = {
        repoId,
        expectedBaseRevision: baseRevision,
        requestId: "durable-request",
        task: "Verify restart",
      }
      const accepted = await withServer(repo, db, async (otherUrl) => {
        expect((await repository(otherUrl)).repoId).toBe(repoId)
        const [accepted, duplicate] = await Promise.all([admit(url, input), admit(otherUrl, input)])
        expect(duplicate).toEqual(accepted)

        return accepted
      })
      expect((await list(url)).items).toEqual([accepted])
      if (process.platform !== "win32") expect((await stat(db)).mode & 0o777).toBe(0o600)
      return { input, accepted }
    })

    git(repo, "commit", "--allow-empty", "-m", "move head while workflow service is stopped")
    await withServer(repo, db, async (url) => {
      expect((await repository(url)).baseRevision).not.toBe(accepted.baseRevision)
      expect(await admit(url, input)).toEqual(accepted)
      expect(await list(url)).toEqual({ items: [accepted], nextCursor: null })
      const response = await fetch(new URL(`/api/efp/runs/${accepted.runId}`, url), { headers: clientHeaders })
      expect(response.status).toBe(200)
      expect(decodeRun(await response.json())).toEqual(accepted)
    })
  })
}, 25_000)

test("uses a stable cursor during new admissions and searches Unicode task text", async () => {
  await withFixture(async (root) => {
    const repo = await initRepo(root, "pagination")
    await withServer(repo, join(root, "history.sqlite"), async (url) => {
      const { repoId, baseRevision } = await repository(url)
      const insert = (requestId: string, task: string) =>
        admit(url, { repoId, expectedBaseRevision: baseRevision, requestId, task })
      const oldest = await insert("oldest", "Первая задача")
      const matching = await insert("unicode", "Проверить Ёлочку и API")
      const newest = await insert("newest", "Свежая задача")
      const first = await list(url, { limit: "2" })
      expect(first.items).toEqual([newest, matching])
      const cursor = first.nextCursor
      if (cursor === null) throw new Error("expected a next page for the three saved runs")

      const arriving = await insert("arriving", "Задача поступила после открытия истории")
      expect(await list(url, { limit: "2", cursor })).toEqual({ items: [oldest], nextCursor: null })
      expect((await list(url, { limit: "2" })).items).toEqual([arriving, newest])
      expect(await list(url, { q: "ёлОЧ" })).toEqual({ items: [matching], nextCursor: null })
      const wrongFilter = new URL("/api/efp/runs", url)
      wrongFilter.search = new URLSearchParams({ cursor }).toString()
      const invalid = await fetch(wrongFilter, {
        headers: { ...clientHeaders, "X-EFP-Query": encodeURIComponent("ёлочка") },
      })
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toEqual({ code: "invalid-input" })
    })
  })
}, 25_000)

test("keeps history and idempotency keys isolated by repository in a shared database", async () => {
  await withFixture(async (root) => {
    const first = await initRepo(root, "first")
    const second = await initRepo(root, "second")
    const db = join(root, "shared.sqlite")
    const requestId = "shared-key"
    const original = await withServer(first, db, async (url) => {
      const { repoId, baseRevision } = await repository(url)
      return admit(url, { repoId, expectedBaseRevision: baseRevision, requestId, task: "First repository" })
    })
    await withServer(second, db, async (url) => {
      const { repoId, baseRevision } = await repository(url)
      expect(repoId).not.toBe(original.repoId)
      expect(await list(url)).toEqual({ items: [], nextCursor: null })
      const hidden = await fetch(new URL(`/api/efp/runs/${original.runId}`, url), { headers: clientHeaders })
      expect(hidden.status).toBe(404)
      expect(await hidden.json()).toEqual({ code: "run-not-found" })

      const separate = await admit(url, {
        repoId,
        expectedBaseRevision: baseRevision,
        requestId,
        task: "Second repository",
      })
      expect(separate.runId).not.toBe(original.runId)
      expect(await list(url)).toEqual({ items: [separate], nextCursor: null })
    })
  })
}, 25_000)

test("rejects unauthorized reads and reports an unavailable database without leaking its path", async () => {
  await withFixture(async (root) => {
    const repo = await initRepo(root, "database")
    const directoryMode = (await stat(root)).mode
    await withServer(repo, root, async (url) => {
      const endpoint = new URL("/api/efp/runs", url)
      const denied = await fetch(endpoint)
      expect(denied.status).toBe(403)
      expect(await denied.json()).toEqual({ code: "invalid-origin" })
      const deniedDetail = await fetch(new URL("/api/efp/runs/00000000-0000-4000-8000-000000000001", url))
      expect(deniedDetail.status).toBe(403)
      expect(await deniedDetail.json()).toEqual({ code: "invalid-origin" })

      const unavailable = await fetch(endpoint, { headers: clientHeaders })
      expect(unavailable.status).toBe(503)
      expect(await unavailable.json()).toEqual({ code: "service-unavailable" })
      expect((await stat(root)).mode).toBe(directoryMode)
    })
  })
}, 25_000)
