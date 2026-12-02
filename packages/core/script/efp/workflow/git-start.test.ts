import { WorkflowRepository, WorkflowRun } from "@opencode/schema/efp-workflow"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"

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
