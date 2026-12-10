import { expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withCodeWorkspace } from "./code-workspace"

/** Runs fixed Git fixture commands and surfaces a failure before exercising the worktree. */
async function git(root: string, ...args: string[]) {
  const command = Bun.spawn(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" })
  const [code, output, error] = await Promise.all([command.exited, command.stdout.text(), command.stderr.text()])
  if (code !== 0) throw new Error(error)
  return output.trim()
}

test("isolates accepted source edits and rejects protected paths and failed verification", async () => {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, "efp-code-fixture-"))
  let retained: string | undefined
  const signal = AbortSignal.timeout(20_000)
  try {
    await git(root, "init", "--template=")
    await writeFile(join(root, "example.ts"), "export const example = 1\n")
    await writeFile(join(root, ".env"), "SECRET=fixture\n")
    await git(root, "add", ".")
    await git(root, "-c", "user.name=EFP", "-c", "user.email=efp@example.test", "-c", "commit.gpgsign=false",
      "commit", "-m", "fixture")
    const revision = await git(root, "rev-parse", "HEAD")

    await withCodeWorkspace(root, revision, "workflow-fixture", async (workspace) => {
      expect(workspace.branch).toBe("feature/workflow_code_workflow_fixture")
      expect(await git(workspace.directory, "branch", "--show-current")).toBe(workspace.branch)
      expect(await workspace.files()).toEqual(["example.ts"])
      expect(await workspace.read("example.ts")).toBe("export const example = 1\n")
      expect(await workspace.read(".env")).toBeUndefined()
      for (const path of ["../example.ts", "package.json", "NUL.ts", "missing/dir.ts", ".env"]) {
        await expect(workspace.apply([{ path, content: "invalid" }])).rejects.toThrow("Invalid patch")
      }
      expect(await workspace.apply([
        { path: "example.ts", content: "export const example = 2\n" },
        { path: "added.ts", content: "export const added = 3\n" },
      ])).toEqual(["added.ts", "example.ts"])
      const verified = await workspace.verify()
      expect(verified.changedPaths).toEqual(["added.ts", "example.ts"])
      expect(verified.diff).toContain("+export const example = 2")
      const oversized = "export const example = '" + "a".repeat(55_000) + "'\n"
      await workspace.apply([{ path: "example.ts", content: oversized }])
      expect(await workspace.verify()).toEqual({ changedPaths: ["added.ts", "example.ts"] })
      retained = workspace.directory
    }, signal)
    expect(await readFile(join(root, "example.ts"), "utf8")).toBe("export const example = 1\n")
    expect(await git(root, "status", "--short")).toBe("")
    if (!retained) throw new Error("Missing retained worktree")
    expect(await git(retained, "diff", "--cached", "--name-only")).toBe("added.ts\nexample.ts")

    let failed: string | undefined
    await expect(withCodeWorkspace(root, revision, "failed-fixture", async (workspace) => {
      failed = workspace.directory
      await workspace.apply([{ path: "example.ts", content: "export const example = 2 \n" }])
      await workspace.verify()
    }, signal)).rejects.toThrow()
    if (!failed) throw new Error("Missing failed worktree")
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(failed)
  } finally {
    if (retained) await git(root, "worktree", "remove", "--force", retained)
    if (await realpath(root) === root) await rm(root, { recursive: true, force: true })
  }
}, 25_000)
