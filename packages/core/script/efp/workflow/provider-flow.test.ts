import {
  WorkflowProviderAttempt,
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunReport,
} from "@opencode/schema/efp-workflow"
import { expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"

const origin = "http://127.0.0.1:4176"
const clientHeaders = { "X-EFP-Client": "workflow" }
const commandHeaders = { ...clientHeaders, origin, "content-type": "application/json" }
const endpoint = "https://example.test/v1/chat/completions"
const taskMarker = "Workflow task content must stay on the local server"
const responseMarker = "Synthetic provider response must stay out of the report"
const keyMarker = "fixture-secret"
const decodeAttempt = Schema.decodeUnknownSync(WorkflowProviderAttempt, { onExcessProperty: "error" })
const decodeRepository = Schema.decodeUnknownSync(WorkflowRepository)
const decodeRun = Schema.decodeUnknownSync(WorkflowRun)
const decodeReport = Schema.decodeUnknownSync(WorkflowRunReport, { onExcessProperty: "error" })

/** Initializes an isolated Git worktree with a committed HEAD and no inherited Git settings. */
async function createRepository(root: string, name: string) {
  const repository = join(root, name)
  await mkdir(repository)
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  }
  for (const args of [
    ["init", "--template=", "-b", "develop"],
    ["commit", "--allow-empty", "-m", "EFP provider flow test base"],
  ]) {
    const result = Bun.spawnSync(
      [
        "git",
        "-C",
        repository,
        "-c",
        "user.name=EFP Provider Flow Test",
        "-c",
        "user.email=efp@example.test",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=" + join(repository, ".git", "provider-flow-test-hooks-disabled"),
        ...args,
      ],
      { env },
    )
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  return repository
}

/** Gets the authorized Git revision and admits a workflow with a recognizable private task. */
async function admit(url: URL) {
  const repository = await fetch(new URL("/api/efp/repository", url), { headers: clientHeaders })
  expect(repository.status).toBe(200)
  const { repoId, baseRevision } = decodeRepository(await repository.json())
  const response = await fetch(new URL("/api/efp/runs", url), {
    method: "POST",
    headers: commandHeaders,
    body: JSON.stringify({
      repoId,
      expectedBaseRevision: baseRevision,
      requestId: "provider-flow-run",
      task: taskMarker,
    }),
  })
  expect(response.status).toBe(201)
  return decodeRun(await response.json())
}

/** Posts an idempotent provider-attempt request over the normal HTTP boundary. */
function startAttempt(url: URL, runId: string, requestId: string, headers: RequestInit["headers"] = commandHeaders) {
  return fetch(new URL("/api/efp/runs/" + runId + "/provider-attempts", url), {
    method: "POST",
    headers,
    body: JSON.stringify({ requestId }),
  })
}

/** Reads the strict report and checks its cache boundary. */
async function readReport(url: URL, runId: string) {
  const response = await fetch(new URL("/api/efp/runs/" + runId + "/report", url), { headers: clientHeaders })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  return decodeReport(await response.json())
}

test("records idempotent synthetic provider attempts and reports only measured usage across service restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "efp-provider-flow-"))
  try {
    const repoRoot = await createRepository(root, "workflow")
    const dbPath = join(root, "runs.sqlite")
    const requests: Request[] = []
    const fakeFetch = async (input: string, init?: RequestInit) => {
      const call = requests.push(new Request(input, init))
      return Response.json({
        choices: [{ message: { content: responseMarker } }],
        ...(call === 1 ? { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } } : {}),
      })
    }
    const providerConfig = { provider: "fixture", model: "fixture-model", endpoint, key: Redacted.make(keyMarker) }
    const providerOptions = { fetch: fakeFetch }
    const server = startWorkflowServer(0, undefined, {
      repoRoot,
      webOrigin: origin,
      dbPath,
      providerConfig,
      providerOptions,
    })

    const admitted = await (async () => {
      try {
        const run = await admit(server.url)
        const denied = await startAttempt(server.url, run.runId, "no-client", {
          origin,
          "content-type": "application/json",
        })
        expect(denied.status).toBe(403)
        const foreignOrigin = await startAttempt(server.url, run.runId, "bad-origin", {
          ...commandHeaders,
          origin: "https://example.test",
        })
        expect(foreignOrigin.status).toBe(403)
        expect(requests).toHaveLength(0)

        const concurrent = await Promise.all([
          startAttempt(server.url, run.runId, "measured-attempt"),
          startAttempt(server.url, run.runId, "measured-attempt"),
        ])
        for (const response of concurrent) expect(response.status).toBe(200)
        const responses = await Promise.all(concurrent.map(async (response) => decodeAttempt(await response.json())))
        expect(new Set(responses.map((attempt) => attempt.attemptId)).size).toBe(1)
        const replay = await startAttempt(server.url, run.runId, "measured-attempt")
        expect(replay.status).toBe(200)
        const measured = decodeAttempt(await replay.json())
        expect(measured).toMatchObject({
          provider: "fixture",
          model: "fixture-model",
          status: "succeeded",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        })
        expect(measured.attemptId).toBe(responses[0].attemptId)
        expect(requests).toHaveLength(1)

        const unknownResponse = await startAttempt(server.url, run.runId, "unmeasured-attempt")
        expect(unknownResponse.status).toBe(200)
        const unknown = decodeAttempt(await unknownResponse.json())
        expect(unknown).toMatchObject({ status: "succeeded", usage: null })
        expect(unknown.attemptId).not.toBe(measured.attemptId)

        const report = await readReport(server.url, run.runId)
        expect(report.providerAttempts).toHaveLength(2)
        expect(report.providerAttempts).toEqual(expect.arrayContaining([measured, unknown]))
        expect(report.usage).toEqual({ knownTokens: null, measuredAttempts: 0, totalAttempts: 0 })
        const publicData = JSON.stringify(report)
        for (const marker of [taskMarker, responseMarker, keyMarker]) expect(publicData).not.toContain(marker)
        expect(requests).toHaveLength(2)
        for (const request of requests) {
          expect(request.url).toBe(endpoint)
          expect(request.headers.get("authorization")).toBe("Bearer " + keyMarker)
          const outgoing = await request.text()
          expect(outgoing).toContain('"messages"')
          expect(outgoing).toContain('"content"')
          expect(outgoing).not.toContain(taskMarker)
          expect(outgoing).not.toContain(keyMarker)
        }
        return { run, measured }
      } finally {
        await server.stop(true)
      }
    })()

    const reopened = startWorkflowServer(0, undefined, {
      repoRoot,
      webOrigin: origin,
      dbPath,
      providerConfig,
      providerOptions,
    })
    try {
      const replay = await startAttempt(reopened.url, admitted.run.runId, "measured-attempt")
      expect(replay.status).toBe(200)
      expect(decodeAttempt(await replay.json())).toEqual(admitted.measured)
      const restored = await readReport(reopened.url, admitted.run.runId)
      expect(restored.providerAttempts).toContainEqual(admitted.measured)
      expect(restored.usage).toEqual({ knownTokens: null, measuredAttempts: 0, totalAttempts: 0 })
    } finally {
      await reopened.stop(true)
    }

    const unconfigured = startWorkflowServer(0, undefined, { repoRoot, webOrigin: origin, dbPath, providerOptions })
    try {
      const rejected = await startAttempt(unconfigured.url, admitted.run.runId, "unconfigured-attempt")
      expect(rejected.status).toBe(503)
      expect(await rejected.json()).toEqual({ code: "provider-unconfigured" })
    } finally {
      await unconfigured.stop(true)
    }

    const foreignRepo = await createRepository(root, "foreign")
    const foreign = startWorkflowServer(0, undefined, {
      repoRoot: foreignRepo,
      webOrigin: origin,
      dbPath,
      providerConfig,
      providerOptions,
    })
    try {
      const rejected = await startAttempt(foreign.url, admitted.run.runId, "foreign-attempt")
      expect(rejected.status).toBe(404)
      expect(await rejected.json()).toEqual({ code: "run-not-found" })
      expect(requests).toHaveLength(2)
    } finally {
      await foreign.stop(true)
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 25_000)
