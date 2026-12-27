import { expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Redacted, Schema } from "effect"
import { WorkflowRepository, WorkflowRun, WorkflowRunClarification, WorkflowRunEventPage, WorkflowRunReport } from "@opencode/schema/efp-workflow"
import { CodeReceipt, type CodeHumanReviewInput } from "./code-receipt"
import { startWorkflowRoutes } from "./start-http"

const origin = "http://127.0.0.1:4176"
const source = "export const title = 'Before'\n"
const changed = "export const title = 'After'\n"

/** Runs only fixed test fixture commands against the temporary repository. */
function git(root: string, ...args: string[]) {
  const child = Bun.spawnSync(["git", "-C", root, "-c", "user.name=EFP Test", "-c",
    "user.email=efp@example.test", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=" + join(root, "no-hooks"), ...args])
  if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr))
  return new TextDecoder().decode(child.stdout).trim()
}

test.each(["patch", "clarified", "changes-requested", "binary-preview", "escape", "unrelated", "documentation", "misclassified", "invalid-diff"] as const)(
  "executes the real Workflow HTTP code boundary: %s", async (kind) => {
  const temporary = await realpath(tmpdir())
  const root = await mkdtemp(join(temporary, "efp-code-flow-"))
  let worktree: string | undefined
  let actionPath: string | undefined
  let calls = 0
  let catalogCalls = 0
  const connection = { provider: "fixture", endpoint: "https://api.example.test/v1/chat/completions", key: Redacted.make("fixture-secret") }
  git(root, "init", "--template=", "-b", "develop")
  await writeFile(join(root, "theme.ts"), source)
  await writeFile(join(root, "theme.md"), "Theme documentation\n")
  if (kind === "binary-preview") await writeFile(join(root, ".gitattributes"), "theme.ts -diff\n")
  git(root, "add", ".")
  git(root, "commit", "-m", "Workflow base")

  const options = {
    routingProfilePath: kind === "clarified" ? join(import.meta.dir, "../../../../../docs/efp/routing-profile.example.json") : undefined,
    manualModels: kind === "patch" ? [{ id: "fixture/manual", label: "Manual" }] : [],
    repoRoot: root, gitBaseBranch: "develop", webOrigin: origin, dbPath: join(root, "runs.db"), codeProvider: connection,
    codeVerificationCommandsJson: JSON.stringify([{ label: "Check theme", command: "bun", args: ["-e",
      "if (!(await Bun.file('theme.ts').text()).includes('After')) process.exit(1)"] }]),
    providerOptions: {
      fetch: async (target: string, init?: RequestInit) => {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-secret")
        if (target.endsWith("/models")) {
          catalogCalls++
          return Response.json({ data: [
            { id: "fixture/lowest-price", type: "chat", pricing: { prompt: 0.1, completion: 0.1 } },
            { id: "fixture/expensive", type: "chat", pricing: { prompt: 2, completion: 2 } },
            { id: "fixture/cheap", type: "chat", pricing: { prompt: 1, completion: 1 }, supported_parameters: ["structured_outputs"] },
          ] })
        }
        const body = JSON.parse(String(init?.body))
        expect(body.model).toBe(kind === "clarified" ? (calls < 2 ? "text-strong" : "text-balanced")
          : kind === "patch" && calls === 2 ? "fixture/manual" : "fixture/cheap")
        const input = JSON.parse(body.messages[1].content)
        if (kind === "clarified") {
          expect(input.task).toContain("Обнови название темы чата")
          expect(input.task).toContain("Сделай с этим что-нибудь")
        }
        const output = [
          { target: kind === "misclassified" ? "documentation" : "implementation",
            search: ["theme"], criteria: ["The chat displays the new title."] },
          { paths: [kind === "documentation" ? "theme.md" : "theme.ts"] },
          { files: [{ path: kind === "escape" ? "../theme.ts" : "theme.ts",
            content: kind === "invalid-diff" ? changed.trimEnd() + "  \n" : changed }] },
          { verdict: kind === "unrelated" ? "reject" : "accept" },
          { verdict: "accept", comment: "Verified the tested title change." },
        ][calls++]
        if (actionPath && calls <= 4) {
          const live = await (await request(actionPath)).json()
          expect(live).toMatchObject({
            status: "running",
            phase: calls <= 2 ? "analysing" : calls === 3 ? "editing" : "reviewing",
          })
        }
        if (calls === 2) expect(input.paths).toEqual(["theme.ts"])
        if (kind === "patch" && calls === 1 && actionPath) {
          expect((await request(actionPath, { action: "pause" })).status).toBe(200)
        }
        if (calls === 3) expect(input.sources).toEqual([{ path: "theme.ts", content: source }])
        if (calls === 4) expect(input.changes).toEqual([{ path: "theme.ts", before: source,
          after: kind === "invalid-diff" ? changed.trimEnd() + "  \n" : changed }])
        return Response.json({
          choices: [{ message: { content: JSON.stringify(output) } }],
          usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
        })
      },
    },
  }
  let routes = startWorkflowRoutes(kind === "changes-requested" ? { ...options, gitBaseBranch: undefined } : options)
  /** Drives the production router with the same headers as the local browser. */
  const request = async (path: string, input?: object, webOrigin = origin, signal?: AbortSignal) => {
    const url = new URL(path, "http://127.0.0.1:4318")
    const response = await routes.handle(new Request(url.href, {
      method: input === undefined ? "GET" : "POST",
      headers: { host: url.host, origin: webOrigin, "x-efp-client": "workflow", "content-type": "application/json" },
      body: input === undefined ? undefined : JSON.stringify(input),
      signal,
    }), url.pathname)
    if (!response) throw new Error("Missing route")
    return response
  }
  try {
    const repo = Schema.decodeUnknownSync(WorkflowRepository)(await (await request("/api/efp/repository")).json())
    const admitted = await request("/api/efp/runs", {
      task: kind === "clarified" ? "Сделай с этим что-нибудь" : "Обнови название темы чата",
      repoId: repo.repoId, expectedBaseRevision: repo.baseRevision, requestId: "test-code-execution",
    })
    expect(admitted.status).toBe(201)
    const run = Schema.decodeUnknownSync(WorkflowRun)(await admitted.json())
    const base = "/api/efp/runs/" + run.runId
    const action = base + "/code-execution"
    if (kind === "clarified") {
      const commands = base + "/commands"
      expect((await request(commands, { command: "ask-clarification", requestId: "ask", expectedSequence: 1 })).ok).toBe(true)
      const { checkpoint } = Schema.decodeUnknownSync(WorkflowRunClarification)(await (await request(base + "/clarification")).json())
      if (!checkpoint) throw new Error("Missing clarification checkpoint")
      expect((await request(commands, {
        command: "answer-clarification", requestId: "answer", expectedSequence: 2,
        checkpointId: checkpoint.checkpointId, answer: "Обнови название темы чата",
      })).ok).toBe(true)
      await routes.dispose()
      routes = startWorkflowRoutes({ ...options, gitBaseBranch: undefined })
    }
    if (kind === "changes-requested") {
      await routes.dispose()
      routes = startWorkflowRoutes(options)
    }
    actionPath = action
    expect(await (await request(action)).json()).toEqual({ status: "pending", changedPaths: [],
      ...(kind === "patch" && { manualModels: options.manualModels }), ...(kind === "clarified" && { effortAvailable: true }) })
    expect(await (await request(action, { decision: "accept" })).json()).toEqual({ code: "invalid-transition" })
    for (const invalid of [
      { decision: "request-changes" },
      { decision: "approve" },
      { extra: true },
      [],
      { decision: "request-changes", comment: " " },
      { decision: "accept", comment: "a".repeat(2001) },
      { decision: "accept", extra: true },
    ]) {
      expect((await request(action, invalid)).status).toBe(400)
    }
    expect((await request(action, { decision: "accept" }, "https://other.invalid")).status).toBe(403)
    expect((await request(action, {}, "https://other.invalid")).status).toBe(403)
    expect(calls).toBe(0)
    const caller = new AbortController()
    const response = await request(action, kind === "patch"
      ? { action: "start", models: { developer: "fixture/manual" } }
      : kind === "clarified" ? { action: "start", effort: "high" } : {}, origin, caller.signal)
    expect(response.status).toBe(200)
    const decodeReceipt = Schema.decodeUnknownSync(CodeReceipt)
    let receipt = decodeReceipt(await response.json())
    expect(receipt).toMatchObject({ status: "running", phase: "analysing" })
    caller.abort()
    for (let attempt = 0; receipt.status === "running" && attempt < 600; attempt++) {
      await Bun.sleep(25)
      receipt = decodeReceipt(await (await request(action)).json())
    }
    if (kind === "patch") {
      expect(receipt).toMatchObject({ status: "paused", completedSteps: 1 })
      const planner = receipt.sessions?.[0]
      expect(calls).toBe(1)
      await routes.dispose()
      routes = startWorkflowRoutes(options)
      receipt = decodeReceipt(await (await request(action, { action: "resume" })).json())
      for (let attempt = 0; receipt.status === "running" && attempt < 600; attempt++) {
        await Bun.sleep(25)
        receipt = decodeReceipt(await (await request(action)).json())
      }
      expect(receipt.sessions?.[0].sessionId).toBe(planner?.sessionId)
      expect(receipt.sessions?.[0].stepIds[0]).toBe(planner?.stepIds[0])
    }
    worktree = receipt.worktree
    const expectedCalls = kind === "misclassified" ? 1 : kind === "documentation" ? 2 : kind === "escape" ? 3 : 4
    expect(receipt.usage).toEqual({ knownTokens: expectedCalls * 10, inputTokens: expectedCalls * 8,
      outputTokens: expectedCalls * 2, measuredAttempts: expectedCalls, totalAttempts: expectedCalls })
    expect(git(root, "rev-parse", run.branch ?? "")).toBe(repo.baseRevision)
    const succeeded = kind === "clarified" || kind === "patch" || kind === "changes-requested" || kind === "binary-preview"
    if (succeeded) {
      expect(receipt).toMatchObject({ status: "succeeded", check: "passed", review: "accepted", changedPaths: ["theme.ts"] })
      if (!worktree) throw new Error("Worktree not returned")
      expect(await readFile(join(worktree, "theme.ts"), "utf8")).toBe(changed)
      expect(git(worktree, "diff", "--cached", "--name-only")).toBe("theme.ts")
      if (kind === "changes-requested") {
        expect(run.branch).toBe("develop")
        expect(receipt.branch).toMatch(/^feature\/workflow_code_/)
      } else expect(receipt.branch).toBe(run.branch ?? undefined)
      expect(receipt.branch).toBe(git(worktree, "branch", "--show-current"))
      if (kind === "binary-preview") {
        expect(receipt).not.toHaveProperty("diff")
        expect((await request(action, { decision: "accept" })).status).toBe(409)
      } else {
        expect(receipt.diff).toContain("-" + source.trim())
        expect(receipt.diff).toContain("+" + changed.trim())
        expect((await request(action, { decision: "accept" })).status).toBe(409)
        if (kind === "patch") {
          expect((await request(action, { action: "test" })).ok).toBe(true)
          for (let attempt = 0; attempt < 300; attempt++) {
            await Bun.sleep(50)
            receipt = decodeReceipt(await (await request(action)).json())
            if (receipt.verification?.status !== "running") break
          }
          expect(receipt.verification?.status).toBe("passed")
          expect((await request(action, { decision: "accept" })).status).toBe(409)
          expect((await request(action, { action: "audit" })).ok).toBe(true)
          for (let attempt = 0; attempt < 300; attempt++) {
            await Bun.sleep(50)
            receipt = decodeReceipt(await (await request(action)).json())
            if (receipt.audit?.status !== "running") break
          }
          expect(receipt.audit?.status).toBe("accepted")
          expect(receipt.usage).toEqual({ knownTokens: 50, inputTokens: 40, outputTokens: 10,
            measuredAttempts: 5, totalAttempts: 5 })
        }
        const otherChange = "export const title = 'Manual edit after execution'\n"
        await writeFile(join(worktree, "theme.ts"), otherChange)
        git(worktree, "add", "--", "theme.ts")
        expect(git(worktree, "diff", "--cached")).toContain(otherChange.trim())
        expect(decodeReceipt(await (await request(action)).json()).diff).toBe(receipt.diff)

        expect((await request(action, { decision: "accept" })).status).toBe(409)
        if (kind === "patch") {
          await writeFile(join(worktree, "theme.ts"), changed)
          git(worktree, "add", "--", "theme.ts")
          git(root, "commit", "--allow-empty", "-m", "Diverged integration branch")
          expect((await request(action, { decision: "accept" })).status).toBe(409)
          git(root, "update-ref", "refs/heads/develop", repo.baseRevision, git(root, "rev-parse", "HEAD"))
        }
        const input: CodeHumanReviewInput = kind === "patch"
          ? { decision: "accept" }
          : { decision: "request-changes", comment: "  Add a keyboard test.  " }
        const [saved, firstReplay] = await Promise.all([request(action, input), request(action, input)])
        expect(saved.status).toBe(200)
        const updated = decodeReceipt(await saved.json())
        expect(await firstReplay.json()).toEqual(updated)
        expect(updated.humanReview).toEqual({
          decision: input.decision,
          ...(input.comment ? { comment: input.comment.trim() } : {}),
          decidedAt: expect.any(Number),
        })
        expect(updated.diff).toBe(receipt.diff)
        const [replay, conflict] = await Promise.all([
          request(action, input),
          request(action, { decision: input.decision, comment: "Different comment" }),
        ])
        expect(await replay.json()).toEqual(updated)
        expect(conflict.status).toBe(409)
        expect(await conflict.json()).toEqual({ code: "request-conflict" })
        expect(git(worktree, "diff", "--cached")).toContain(kind === "patch" ? changed.trim() : otherChange.trim())
        expect(git(worktree, "rev-parse", "HEAD")).toBe(repo.baseRevision)
        receipt = updated
      }
    } else {
      expect(receipt).toMatchObject({
        status: "failed", failure: kind === "unrelated" ? "review-rejected" :
          kind === "misclassified" ? "documentation-not-requested" :
          kind === "invalid-diff" ? "diff-check-failed" : "invalid-proposal", changedPaths: [],
      })
      if (kind === "invalid-diff") expect(receipt.review).toBe("accepted")
      expect((await request(action, { decision: "accept" })).status).toBe(409)
      expect(git(root, "branch", "--list", "feature/workflow_code_*")).toBe("")
    }
    expect(await readFile(join(root, "theme.ts"), "utf8")).toBe(source)
    expect(git(root, "branch", "--show-current")).toBe("develop")
    const events = Schema.decodeUnknownSync(WorkflowRunEventPage)(await (await request(base + "/events")).json())
    const manualEvents = events.items.filter((row) => row.type.startsWith("run.review."))
    if (receipt.humanReview) {
      expect(manualEvents).toEqual([{
        type: kind === "patch" ? "run.review.accepted" : "run.review.changes-requested",
        runId: run.runId,
        revision: repo.baseRevision,
        sequence: expect.any(Number),
        occurredAt: receipt.humanReview.decidedAt,
      }])
    } else {
      expect(manualEvents).toEqual([])
    }
    const recorded = events.items.flatMap((row) => row.agent ? [row.agent.role + "." + row.agent.status] : [])
    expect(recorded).toEqual(expectedCalls <= 2
      ? ["decision.started", "decision.failed"]
      : kind === "escape"
        ? ["decision.started", "decision.succeeded", "developer.started", "developer.failed"]
        : ["decision.started", "decision.succeeded", "developer.started", "developer.succeeded", "reviewer.started",
            kind === "unrelated" ? "reviewer.failed" : "reviewer.succeeded",
            ...(kind === "patch" ? ["reviewer.started", "reviewer.succeeded"] : [])])
    const report = Schema.decodeUnknownSync(WorkflowRunReport, { onExcessProperty: "error" })(await (await request(base + "/report")).json())
    expect(report.roles).toEqual([
      { role: "decision", attempts: Math.min(2, expectedCalls), knownTokens: Math.min(20, expectedCalls * 10) },
      ...(expectedCalls >= 3 ? [{ role: "developer", attempts: 1, knownTokens: 10 }] : []),
      ...(expectedCalls >= 4 ? [{ role: "reviewer", attempts: kind === "patch" ? 2 : 1, knownTokens: kind === "patch" ? 20 : 10 }] : []),
    ])
    expect(report.criteria.map(({ status }) => status)).toEqual([
      succeeded ? "passed" : "unknown",
      succeeded || kind === "invalid-diff" ? "passed" : kind === "unrelated" ? "failed" : "unknown",
      ...(receipt.verification ? ["passed"] as const : []),
      ...(receipt.audit ? ["passed"] as const : []),
      ...(receipt.humanReview ? [kind === "patch" ? "passed" : "failed"] as const : []),
    ])
    await routes.dispose()
    routes = startWorkflowRoutes(options)
    expect(await (await request(action, {})).json()).toEqual(receipt)
    if (receipt.humanReview) {
      const { decision, comment } = receipt.humanReview
      expect(await (await request(action, { decision, comment })).json()).toEqual(receipt)
    }
    expect(calls).toBe(expectedCalls + Number(kind === "patch"))
    expect(catalogCalls).toBe(kind === "clarified" ? 0 : 1)
  } finally {
    await routes.dispose()
    if (worktree && worktree.startsWith(join(temporary, "efp-code-"))) git(root, "worktree", "remove", "--force", worktree)
    if (root.startsWith(join(temporary, "efp-code-flow-")) && await realpath(root) === root)
      await rm(root, { force: true, recursive: true })
  }
}, 60_000)
