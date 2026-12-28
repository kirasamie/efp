import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Redacted, Schema } from "effect"
import { WorkflowRepository, WorkflowRun } from "@opencode/schema/efp-workflow"
import { CodeReceipt, completeCodeSessions } from "./code-receipt"
import { planBatch } from "./code-batch"
import { startWorkflowRoutes } from "./start-http"

test("pack five file-level goals into three sessions without widening scope or guessing missing files", async () => {
  const edit = ["one.ts", "two.ts", "three.ts", "four.ts", "five.ts"]
  const plan = (ids: number[]) => planBatch({ edit, create: [] }, edit, "Update modules", [], async () =>
    JSON.stringify({ groups: ids.map((id) => ({ goal: "File " + id, ids: [id] })) }))
  const result = await plan([4, 5, 1, 2, 3])
  expect(result.map((entry) => entry.paths)).toEqual([["four.ts", "five.ts"], ["one.ts", "two.ts"], ["three.ts"]])
  expect(result[0].goal).toBe("File 4 · File 5")
  await expect(plan([4, 5, 1, 2, 2])).rejects.toThrow("invalid-assignment")
  await expect(plan([4, 5, 1, 2])).rejects.toThrow("invalid-assignment")
})

/** Only the provider transport is replaced. OpenCode, Git, SQLite, HTTP handlers and test commands are real. */
test("batch resumes between developers, binds credentials and repairs a rejected audit only once", async () => {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, "efp-batch-test-"))
  const kept = new Set<string>()
  const git = (...args: string[]) => {
    const child = Bun.spawnSync(["git", "-C", root, "-c", "user.name=EFP", "-c", "user.email=efp@example.test",
      "-c", "core.hooksPath=" + join(root, "no-hooks"), "-c", "commit.gpgsign=false", ...args])
    if (child.exitCode) throw new Error("temporary Git fixture unavailable")
    return new TextDecoder().decode(child.stdout).trim()
  }
  git("init", "--template=", "-b", "develop")
  await writeFile(join(root, "one.ts"), "export const one = 1\n")
  await writeFile(join(root, "two.ts"), "export const two = 2\n")
  git("add", ".")
  git("commit", "-m", "base")
  const webOrigin = "http://127.0.0.1:4176"
  const batch = { edit: ["one.ts", "two.ts"], create: ["three.ts", "four.ts"] }
  const assignment = [{ goal: "First pair", paths: ["one.ts", "three.ts"] },
    { goal: "Second pair", paths: ["two.ts", "four.ts"] }]
  const connection = (provider: string) => ({
    provider, key: Redacted.make(provider + "-private-fixture"), endpoint: "https://" + provider + ".example.test/v1/chat/completions",
    model: "same-id", responseFormat: "json_schema" as const,
  })
  let action = ""
  let calls = 0
  const options = {
    repoRoot: root, gitBaseBranch: "develop", webOrigin, dbPath: join(root, "local.db"),
    providerConfig: connection("planner"),
    codeConnections: { developer: connection("worker"), reviewer: connection("critic") },
    codeVerificationCommandsJson: JSON.stringify([{ label: "Verify module", command: "bun",
      args: ["-e", "if (!(await Bun.file('four.ts').text()).includes('four = 4')) process.exit(1)"] }]),
    providerOptions: {
      fetch: async (target: string, init?: RequestInit) => {
        // The repair freezes the assignments and skips the second planning request.
        const step = calls >= 7 ? calls - 5 : calls % 6
        calls++
        const role = step < 2 ? "planner" : step < 4 ? "worker" : "critic"
        expect(target).toBe(connection(role).endpoint)
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + role + "-private-fixture")
        expect(String(init?.body)).not.toContain("private-fixture")
        const body = JSON.parse(String(init?.body))
        expect(body.response_format?.type).toBe("json_schema")
        const input = JSON.parse(body.messages[1].content)
        if (calls > 6 && step < 5) expect(input.feedback).toMatchObject({ reason: "audit", comment: "Correct one" })
        if (step === 2 || step === 3) {
          expect(body.response_format.json_schema.schema.required).toEqual(["file1", "file2"])
          expect(input.workerIndex).toBe(step - 2)
          expect(input.sources.map((file: { path: string }) => file.path)).toEqual(assignment[step - 2].paths)
        }
        if (calls === 3) expect((await request(action, { action: "pause" })).ok).toBe(true)
        const output = [
          { target: "implementation", criteria: ["Update all modules"] },
          { groups: [{ goal: "First pair", ids: [1, 3] }, { goal: "Second pair", ids: [2, 4] }] },
          calls > 6 ? { file1: [{ before: "= 10", after: "= 11" }], file2: [] } :
            { file1: [{ before: "const one", after: "const one" }, { before: "= 1", after: "= 10" }],
              file2: [{ before: "", after: "export const three = 3" }] },
          calls > 6 ? { file1: [], file2: [] } : { file1: [{ before: "", after: "export const twenty = 20" }],
            file2: [{ before: "", after: "export const four = 4" }] },
          { verdict: "accept", comment: "All four" },
          calls > 6 ? { verdict: "accept", comment: "Corrected" } : { verdict: "reject", comment: "Correct one" },
        ][step]
        return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }],
          usage: { prompt_tokens: 8, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens: 2, total_tokens: 10, cost_rub: 0.125 } })
      },
    },
  }
  let routes = startWorkflowRoutes(options)
  async function request(path: string, body?: object) {
    const url = new URL(path, "http://127.0.0.1:4318")
    const response = await routes.handle(new Request(url.href, {
      method: body ? "POST" : "GET",
      headers: { host: url.host, origin: webOrigin, "x-efp-client": "workflow", "content-type": "application/json" },
      body: body && JSON.stringify(body),
    }), url.pathname)
    if (!response) throw new Error("route missing")
    return response
  }
  async function perform(body: object) {
    let reply = await request(action, body)
    for (let i = 0; i < 600; i++) {
      expect(reply.status).toBe(200)
      const code = Schema.decodeUnknownSync(CodeReceipt)(await reply.json())
      if (code.worktree) kept.add(code.worktree)
      if (code.status !== "running" && code.verification?.status !== "running" && code.audit?.status !== "running") return code
      await Bun.sleep(25)
      reply = await request(action)
    }
    throw new Error("step timeout")
  }
  try {
    const repo = Schema.decodeUnknownSync(WorkflowRepository)(await (await request("/api/efp/repository")).json())
    const run = Schema.decodeUnknownSync(WorkflowRun)(await (await request("/api/efp/runs", {
      task: "Update four TypeScript modules", repoId: repo.repoId, requestId: "batch-test", expectedBaseRevision: repo.baseRevision,
    })).json())
    const base = "/api/efp/runs/" + run.runId
    action = base + "/code-execution"
    for (const create of [["../three.ts"], ["ONE.ts"], ["package.json"], ["three.ts", "Three.ts"]])
      expect((await request(action, { action: "start", batch: { edit: ["one.ts"], create } })).status).toBe(400)
    expect(calls).toBe(0)
    const paused = await perform({ action: "start", batch })
    expect(paused).toMatchObject({ status: "paused", completedSteps: 3, usage: { knownTokens: 30 } })
    await routes.dispose()
    routes = startWorkflowRoutes(options)
    const done = await perform({ action: "resume" })
    expect(done).toMatchObject({ status: "succeeded", completedSteps: 5, batch,
      roleProviders: { decision: "planner", developer: "worker", reviewer: "critic" } })
    expect(completeCodeSessions(done.sessions, 2)).toBe(true)
    expect(completeCodeSessions(done.sessions)).toBe(false)
    expect(done.sessions?.[1].sessionId).toBe(paused.sessions?.[1].sessionId)
    expect(done.sessions?.map(({ knownTokens }) => knownTokens)).toEqual([20, 10, 10, 10])
    expect(done.changedPaths.slice().sort()).toEqual([...batch.edit, ...batch.create].sort())
    expect(done.diff).toContain(" export const two = 2\n+export const twenty = 20")
    expect((await perform({ action: "test" })).verification?.status).toBe("passed")
    const denied = await perform({ action: "audit" })
    expect(denied.audit?.status).toBe("rejected")
    expect(denied.usage).toEqual({ knownTokens: 60, measuredAttempts: 6, totalAttempts: 6, inputTokens: 48,
      outputTokens: 12, cachedTokens: 18, cost: 0.75, currency: "RUB" })
    expect((await request(action, { decision: "accept" })).status).toBe(409)
    const repair = () => request(base + "/repair", { reason: "audit" })
    const child = Schema.decodeUnknownSync(WorkflowRun)(await (await repair()).json())
    expect(child.retryOf).toBe(run.runId)
    expect(await (await repair()).json()).toEqual(child)
    expect(calls).toBe(6)
    action = "/api/efp/runs/" + child.runId + "/code-execution"
    expect(await (await request(action)).json()).toMatchObject({ status: "pending", batch, repair: { reason: "audit" } })
    expect((await request(action, { action: "start", batch: { edit: ["one.ts"], create: [] } })).status).toBe(400)
    const revision = await perform({ action: "start" })
    expect(revision).toMatchObject({ status: "succeeded", repair: { reusePlan: true } })
    expect(revision.diff).toContain("one = 11")
    expect(revision.subtasks).toEqual(done.subtasks)
    expect(revision.phaseUsage?.analysing?.totalAttempts).toBe(1)
    expect((await perform({ action: "test" })).verification?.status).toBe("passed")
    expect((await perform({ action: "audit" })).audit?.status).toBe("accepted")
    expect((await request("/api/efp/runs/" + child.runId + "/repair", { reason: "audit" })).status).toBe(409)
    expect(calls).toBe(11)
    expect(git("rev-parse", "HEAD")).toBe(repo.baseRevision)
  } finally {
    await routes.dispose()
    for (const path of kept) {
      if (path.startsWith(join(temp, "efp-code-")) && await realpath(path) === path)
        git("worktree", "remove", "--force", path)
    }
    if (root.startsWith(join(temp, "efp-batch-test-")) && await realpath(root) === root)
      await rm(root, { force: true, recursive: true })
  }
}, 60_000)
