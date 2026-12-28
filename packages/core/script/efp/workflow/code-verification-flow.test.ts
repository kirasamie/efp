import { WorkflowRepository, WorkflowRun } from "@opencode/schema/efp-workflow"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"
import { CodeReceipt } from "./code-receipt"
import { readCodeVerificationConfig } from "./code-verification-config"
import { withCodeWorkspace } from "./code-workspace"

const origin = "http://127.0.0.1:4176"
const headers = { origin, "content-type": "application/json", "x-efp-client": "workflow" }
const key = "test-provider-key-fixture"
const receipt = Schema.decodeUnknownSync(CodeReceipt)

/** Runs fixed Git fixture commands with hooks disabled. */
function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync([
    "git", "-C", root, "-c", "user.name=EFP Test", "-c", "user.email=efp@example.test", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=" + join(root, "no-hooks"), ...args,
  ])
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

/** Only explicitly configured, direct commands are eligible for execution. */
test("validates the operator's test configuration without parsing a shell command", () => {
  expect(readCodeVerificationConfig(undefined)).toEqual({ state: "unconfigured" })
  expect(readCodeVerificationConfig("[broken")).toEqual({ state: "invalid" })
  expect(readCodeVerificationConfig('[{"label":"Check","command":"bun test","args":[]}]')).toEqual({ state: "invalid" })
  expect(readCodeVerificationConfig('[{"label":"Check","command":"bun","args":[],"shell":true}]')).toEqual({ state: "invalid" })
  expect(readCodeVerificationConfig('[{"label":"Check","command":"bun","args":["test"]}]')).toEqual({
    state: "configured", commands: [{ label: "Check", command: process.execPath, args: ["--no-env-file", "--no-install", "test"] }],
  })
})

test.each(["pass", "failure", "oversize", "mismatch-before", "mismatch-after", "interrupted"] as const)(
  "runs tests exactly once against the retained patch through Workflow HTTP: %s", async (kind) => {
    const temporary = await realpath(tmpdir())
    const root = await mkdtemp(join(temporary, "efp-verification-flow-"))
    const dbPath = join(root, ".git", "workflow.sqlite")
    let server: ReturnType<typeof startWorkflowServer> | undefined
    let worktree: string | undefined
    let calls = 0
    try {
      git(root, "init", "--template=", "-b", "develop")
      await writeFile(join(root, "theme.ts"), "export const title = 'Before'\n")
      await writeFile(join(root, ".gitignore"), ".env\n.verifier-*\n")
      git(root, "add", "--", "theme.ts", ".gitignore")
      git(root, "commit", "-m", "Verification fixture")
      const base = git(root, "rev-parse", "HEAD")
      const descendantScript =
        "setTimeout(() => require('node:fs').writeFileSync('.verifier-survived', 'unexpected'), 2_500)"
      const descendant = "Bun.spawn([" + JSON.stringify(process.execPath) + ",'--no-env-file','-e'," +
        JSON.stringify(descendantScript) + "],{stdin:'ignore',stdout:'ignore',stderr:'ignore'});" +
        "fs.writeFileSync('.verifier-child-ready','ready');setInterval(() => {}, 1_000)"
      const childScript = [
        "const fs = require('node:fs')",
        "fs.appendFileSync('.verifier-calls', 'called\\n')",
        "if (process.env.EFP_FIXTURE_KEY || process.env.AI_API_KEY || process.env.GITHUB_TOKEN) process.exit(44)",
        kind === "pass" ? "console.log('fixture passed')" : "",
        kind === "failure" ? "console.error('failure ' + " + JSON.stringify(key) + "); process.exit(7)" : "",
        kind === "oversize" ? "console.log('x'.repeat(10_000))" : "",
        kind === "mismatch-after" ? "fs.writeFileSync('theme.ts','mutated'); console.log('modified patch')" : "",
        kind === "interrupted" ? descendant : "",
      ].filter(Boolean).join(";")
      const config = JSON.stringify([
        { label: "Fixture verification", command: process.execPath, args: ["-e", childScript] },
        ...(kind === "mismatch-after" ? [{
          label: "Unexpected second command", command: process.execPath,
          args: ["-e", "require('node:fs').appendFileSync('.verifier-calls','unexpected')"],
        }] : []),
      ])
      const launch = (commands?: string) => startWorkflowServer(0, undefined, {
        repoRoot: root, webOrigin: origin, dbPath, gitBaseBranch: "develop", codeVerificationCommandsJson: commands,
        providerConfig: {
          provider: "fixture", endpoint: "https://provider.example.test/v1/chat/completions",
          model: "fixture", key: Redacted.make(key),
        },
        providerOptions: {
          fetch: async () => {
            calls++
            throw new Error("Verification cannot use AI")
          },
        },
      })
      server = launch(config)
      const request = async (path: string, body?: object, from = origin) => {
        if (!server) throw new Error("Missing test server")
        return fetch(new URL(path, server.url), {
          method: body === undefined ? "GET" : "POST", headers: { ...headers, origin: from },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      }
      const repository = Schema.decodeUnknownSync(WorkflowRepository)(await (await request("/api/efp/repository")).json())
      const admitted = await request("/api/efp/runs", { repoId: repository.repoId, requestId: "verify-fixture",
        expectedBaseRevision: base, task: "Fix the theme title" })
      expect(admitted.status).toBe(201)
      const run = Schema.decodeUnknownSync(WorkflowRun)(await admitted.json())
      const action = "/api/efp/runs/" + run.runId + "/code-execution"
      const saved = await withCodeWorkspace(root, base, run.runId, async (workspace) => {
        await workspace.apply([{ path: "theme.ts", content: "export const title = 'After'\n" }])
        const verified = await workspace.verify()
        if (!verified.diff) throw new Error("Missing test diff")
        return {
          status: "succeeded", review: "accepted", check: "passed", revision: base,
          changedPaths: verified.changedPaths, diff: verified.diff, branch: workspace.branch, worktree: workspace.directory,
        } satisfies CodeReceipt
      }, AbortSignal.timeout(10_000))
      worktree = saved.worktree
      await writeFile(join(worktree, ".env"), "EFP_FIXTURE_KEY=must-not-be-loaded\n")
      if (kind === "mismatch-before") await writeFile(join(worktree, "theme.ts"), "unexpected\n")
      {
        using db = new Database(dbPath)
        db.query("INSERT INTO efp_code_execution_v1 (run_id,receipt) VALUES (?,?)").run(run.runId, JSON.stringify(saved))
      }

      expect(receipt(await (await request(action)).json())).toMatchObject({
        verificationConfigured: true,
      })
      expect(receipt(await (await request(action)).json()).verification).toBeUndefined()
      expect((await request(action, { action: "test", command: "untrusted" })).status).toBe(400)
      expect((await request(action, { action: "test" }, "https://other.invalid")).status).toBe(403)
      const [begin, replay] = await Promise.all([request(action, { action: "test" }), request(action, { action: "test" })])
      expect(begin.status).toBe(200)
      expect(replay.status).toBe(200)
      const initial = receipt(await begin.json()).verification
      expect(initial?.status).toBe("running")
      expect(receipt(await replay.json()).verification?.startedAt).toBe(initial?.startedAt)

      const marker = join(worktree, ".verifier-calls")
      if (kind === "interrupted") {
        const childReady = join(worktree, ".verifier-child-ready")
        for (let attempt = 0; attempt < 120; attempt++) {
          if (await access(childReady).then(() => true, () => false)) break
          await Bun.sleep(25)
        }
        expect(await readFile(childReady, "utf8")).toBe("ready")
        await server.stop(true)
        server = launch(config)
        await Bun.sleep(2_600)
        expect(await access(join(worktree, ".verifier-survived")).then(() => true, () => false)).toBe(false)
      }
      let completed: CodeReceipt | undefined
      for (let attempt = 0; attempt < 160; attempt++) {
        completed = receipt(await (await request(action)).json())
        if (completed.verification?.status !== "running") break
        await Bun.sleep(75)
      }
      const result = completed?.verification
      expect(result?.finishedAt).toBeNumber()
      expect(result?.status).toBe(kind === "pass" || kind === "oversize" ? "passed" : "failed")
      const acceptance = await request(action, { decision: "accept" })
      expect(acceptance.status).toBe(result?.status === "passed" ? 200 : 409)
      if (result?.status === "failed") {
        expect((await request(action, { decision: "request-changes", comment: "Fix the failed check" })).status).toBe(200)
      }
      if (kind === "failure") {
        expect(result).toMatchObject({ failure: "test-failed", commands: [{ exitCode: 7 }] })
        expect(result?.commands[0]?.output).toContain("скрыт")
        expect(JSON.stringify(result)).not.toContain(key)
      }
      if (kind === "oversize") expect(result?.commands[0]?.output).toContain("превышен лимит")
      if (kind === "pass") expect(result?.commands[0]?.output).toContain("fixture passed")
      if (kind === "interrupted") expect(result?.failure).toBe("interrupted")
      if (kind === "mismatch-before" || kind === "mismatch-after") expect(result?.failure).toBe("worktree-mismatch")
      if (kind === "mismatch-before") expect(await access(marker).then(() => true, () => false)).toBe(false)
      else expect(await readFile(marker, "utf8")).toBe("called\n")
      expect(git(root, "rev-parse", "HEAD")).toBe(base)
      expect(git(worktree, "rev-parse", "HEAD")).toBe(base)

      await server.stop(true)
      server = launch()
      const restarted = receipt(await (await request(action)).json())
      expect(restarted.verification).toEqual(result)
      expect(restarted.verificationConfigured).toBe(false)
      expect(receipt(await (await request(action, { action: "test" })).json()).verification).toEqual(result)
      expect(calls).toBe(0)
    } finally {
      await server?.stop(true)
      if (worktree?.startsWith(join(temporary, "efp-code-"))) git(root, "worktree", "remove", "--force", worktree)
      if (root.startsWith(join(temporary, "efp-verification-flow-")) && await realpath(root) === root)
        await rm(root, { force: true, recursive: true })
    }
  },
  30_000,
)
