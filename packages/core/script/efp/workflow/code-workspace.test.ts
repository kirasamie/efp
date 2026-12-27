import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { initGit } from "../../../test/fixture/git"
import { isCodeSourcePath, withCodeWorkspace } from "./code-workspace"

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

test("admits only unambiguous module paths and protects occupied worktrees", async () => {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, "efp-code-paths-"))
  const retained = new Set<string>()
  const signal = AbortSignal.timeout(25_000)
  try {
    await initGit(root, "--template=")
    await mkdir(join(root, "src"))
    const long = "src/" + "a".repeat(173) + ".ts"
    await writeFile(join(root, long), "export const known = 1\n")
    await writeFile(join(root, ".gitignore"), "src/*.generated.ts\n")
    await git(root, "-c", "core.longpaths=true", "add", ".")
    await git(root, "commit", "-m", "paths")
    const revision = await git(root, "rev-parse", "HEAD")
    const blob = await git(root, "rev-parse", "HEAD:" + long)
    await withCodeWorkspace(root, revision, "exact", async (workspace) => {
      retained.add(workspace.directory)
      const { canCreate } = workspace
      if (!canCreate) throw new Error("Missing file creation checks")
      expect(await workspace.files()).not.toContain(long)
      expect(await workspace.read(long)).toBe("export const known = 1\n")
      for (const path of ["../out.ts", "C:/bad.ts", "src\\bad.ts", "src/.env.ts", "src/AUX.ts", "src/vite.config.ts"]) {
        expect(isCodeSourcePath(path)).toBe(false)
      }
      for (const path of [long, long.toUpperCase(), "SRC/new.ts", "src/missing/a.ts", "src/new.generated.ts", "src/data.json"]) {
        expect(await canCreate(path)).toBe(false)
      }
      const dir = join(workspace.directory, "src")
      const original = join(workspace.directory, "original")
      await rename(dir, original)
      await symlink(root, dir, process.platform === "win32" ? "junction" : "dir")
      try {
        expect(await canCreate("src/out.ts")).toBe(false)
        await expect(workspace.apply([{ path: "src/out.ts", content: "no" }])).rejects.toThrow("Invalid patch")
      } finally {
        await unlink(dir)
        await rename(original, dir)
      }
      await git(workspace.directory, "update-index", "--add", "--cacheinfo", "100644," + blob + ",src/Index.ts")
      expect(await canCreate("src/index.ts")).toBe(false)
      await git(workspace.directory, "update-index", "--force-remove", "--", "src/Index.ts")
      const changes = Array.from({ length: 11 }, (_, i) => ({
        path: "src/module" + i + ".ts", content: "export const value = " + i + "\n",
      }))
      changes.push({ path: long, content: "export const known = 2\n" })
      await expect(workspace.apply([...changes, { path: "src/extra.ts", content: "extra" }])).rejects.toThrow("Invalid patch size")
      expect(await canCreate(changes[0].path)).toBe(true)
      expect(await workspace.apply(changes)).toHaveLength(12)
      const result = await workspace.verify()
      expect(result.changedPaths).toHaveLength(12)
      expect(result.diff).toContain("new file mode")
      expect(result.diff).toContain("+export const known = 2")
      await git(workspace.directory, "restore", "--staged", "--", changes[0].path)
      await expect(workspace.verify()).rejects.toThrow("Unexpected workspace changes")
    }, signal)
    let occupied = ""
    await expect(withCodeWorkspace(root, revision, "conflict", async (workspace) => {
      occupied = workspace.directory
      retained.add(occupied)
      expect(await workspace.canCreate?.("src/new.ts")).toBe(true)
      await writeFile(join(occupied, "src/New.ts"), "other writer\n")
      expect(await workspace.canCreate?.("src/new.ts")).toBe(false)
      await workspace.apply([{ path: "src/new.ts", content: "overwrite" }])
    }, signal)).rejects.toThrow("Invalid patch")
    expect(await readFile(join(occupied, "src/New.ts"), "utf8")).toBe("other writer\n")
    expect(await git(root, "status", "--short")).toBe("")
  } finally {
    for (const path of retained) {
      if (await realpath(path).catch(() => undefined) === path)
        await git(root, "worktree", "remove", "--force", path)
    }
    if (await realpath(root) === root) await rm(root, { recursive: true, force: true })
  }
}, 30_000)
