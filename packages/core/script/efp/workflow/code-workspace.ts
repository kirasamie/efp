import { execFile } from "node:child_process"
import { lstat, mkdtemp, readFile, realpath, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { promisify } from "node:util"
import { maxCodeReviewDiffBytes } from "./code-receipt"

const exec = promisify(execFile)
const maxFileBytes = 96 * 1024
const gitObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const safeDiffOptions = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--no-renames", "--ignore-submodules=none"]
const sourceExtension = /\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|json|md|txt|py|rs|go|java|kt|sql)$/i
const privatePath = /(?:^|\/)(?:node_modules|vendor|dist|build|coverage|fixtures?|migrations?|credentials?|secrets?)(?:\/|\.|$)/i
const executableConfig = /(?:^|\/)(?:package\.json|tsconfig(?:\.[^.]+)?\.json|[^/]*\.config\.[^/]+|[^/]*lock\.[^/]+)$/i
const windowsReserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i

/** Provides bounded source access and fixed verification in one isolated Git worktree. */
export interface CodeWorkspace {
  readonly directory: string
  readonly branch: string
  files(): Promise<readonly string[]>
  read(path: string): Promise<string | undefined>
  apply(files: readonly { readonly path: string; readonly content: string }[]): Promise<readonly string[]>
  /** Verifies an immutable tree of the staged files and returns a complete text preview when possible. */
  verify(): Promise<{ readonly changedPaths: readonly string[]; readonly diff?: string }>
}

/** Restricts edits to source files with unambiguous relative paths on Windows and POSIX. */
function sourcePath(path: string) {
  return path.length <= 240 &&
    path.split("/").every((part) =>
      /^[a-z0-9_(\[][a-z0-9_().@\[\] -]*$/i.test(part) &&
      !part.endsWith(".") && !part.endsWith(" ") && !windowsReserved.test(part),
    ) &&
    sourceExtension.test(path) && !privatePath.test(path) && !executableConfig.test(path)
}

/** Makes Git child processes independent of provider credentials and ambient Git overrides. */
function gitEnvironment() {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(?:path|pathext|systemroot|windir|comspec|systemdrive|tmp|temp|tmpdir|homedrive|homepath|userprofile|home)$/i.test(name),
    )),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
  }
}

/** Opens a pinned run-owned worktree and retains successful output outside the working checkout. */
export async function withCodeWorkspace<A>(
  repoRoot: string,
  baseRevision: string,
  runId: string,
  use: (workspace: CodeWorkspace) => Promise<A>,
  signal: AbortSignal,
): Promise<A> {
  if (!gitObjectId.test(baseRevision) || !/^[0-9a-z-]{1,80}$/i.test(runId))
    throw new Error("Invalid worktree identity")

  const root = await realpath(repoRoot)
  const env = gitEnvironment()

  /** Runs one internal Git operation with hooks, filesystem monitor and remote protocols disabled. */
  const git = async (
    directory: string,
    args: readonly string[],
    activeSignal: AbortSignal = signal,
    maxBuffer = 8 * 1024 * 1024,
  ) =>
    (await exec("git", [
      "--no-pager", "--no-replace-objects", "-C", directory,
      "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
      "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false",
      ...args,
    ], { env, signal: activeSignal, timeout: 10_000, maxBuffer, windowsHide: true })).stdout

  const config = await git(root, ["config", "--list", "--name-only"])
  if (config.split(/\r?\n/).some((key) => /^filter\..+\.(?:clean|smudge|process)$/i.test(key)))
    throw new Error("Git repository config enables an external checkout filter")
  const directory = await realpath(await mkdtemp(join(await realpath(tmpdir()), "efp-code-" + runId + "-")))
  const branch = "feature/workflow_code_" + runId.toLowerCase().replaceAll("-", "_")
  const branchRef = "refs/heads/" + branch
  let created = false
  let retained = false
  try {
    await git(root, ["update-ref", branchRef, baseRevision, "0".repeat(baseRevision.length)])
    created = true
    await git(root, ["worktree", "add", directory, branch])
    if ((await git(directory, ["rev-parse", "--verify", "HEAD"])).trim() !== baseRevision)
      throw new Error("Worktree checkout does not match the admitted revision")
    const tree = (await git(directory, ["ls-files", "-z"])).split("\0").filter(sourcePath)
    const tracked = new Set(tree)
    const staged = new Set<string>()

    /** Rejects symlinks, junctions and paths outside the isolated worktree. */
    const file = async (path: string, allowNew: boolean) => {
      if (!sourcePath(path)) return
      const target = resolve(directory, path)
      const parent = await realpath(dirname(target)).catch(() => undefined)
      if (!parent || parent !== dirname(target) || relative(directory, parent).split(/[\\/]/)[0] === "..") return
      const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      })
      if (info) return info.isFile() && info.size <= maxFileBytes ? target : undefined
      if (allowNew && !tracked.has(path)) return target
    }

    const value = await use({
      directory,
      branch,
      async files() {
        return tree.filter((path) => path.length < 180).slice(0, 8_000)
      },
      async read(path) {
        signal.throwIfAborted()
        if (!tracked.has(path)) return
        const target = await file(path, false)
        if (!target) return
        const bytes = await readFile(target, { signal })
        if (bytes.length > maxFileBytes || bytes.includes(0)) return
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        } catch {
          return undefined
        }
      },
      async apply(changes) {
        const names = new Set(changes.map(({ path }) => path.toLowerCase()))
        if (!changes.length || changes.length > 12 || names.size !== changes.length) throw new Error("Invalid patch size")
        const writes = []
        for (const change of changes) {
          signal.throwIfAborted()
          const target = await file(change.path, true)
          if (!target || (!tracked.has(change.path) && await lstat(target).then(() => true, () => false)) ||
            change.content.includes("\0") || Buffer.byteLength(change.content) > maxFileBytes)
            throw new Error("Invalid patch path or content")
          writes.push({ target, change })
        }
        for (const { target, change } of writes) {
          await writeFile(target, change.content, { encoding: "utf8", signal, flag: tracked.has(change.path) ? "w" : "wx" })
          staged.add(change.path)
        }
        await git(directory, ["--literal-pathspecs", "add", "--", ...staged])
        return (await git(directory, ["diff", ...safeDiffOptions, "--cached", "--name-only", "-z", baseRevision, "--"]))
          .split("\0").filter(Boolean)
      },
      async verify() {
        if (!staged.size) throw new Error("No patch prepared")
        const tree = (await git(directory, ["write-tree"])).trim()
        if (!gitObjectId.test(tree)) throw new Error("Invalid staged tree")
        const comparison = [baseRevision, tree, "--"]
        const paths = (await git(directory, ["diff", ...safeDiffOptions, "--name-only", "-z", ...comparison]))
          .split("\0").filter(Boolean)
        if (!paths.length || paths.some((path) => !staged.has(path))) throw new Error("Unexpected staged files")

        await git(directory, ["diff", ...safeDiffOptions, "--check", ...comparison])
        await git(directory, ["diff", ...safeDiffOptions, "--check", "--"])

        // A missing full preview remains unavailable; never expose truncated or binary output.
        const diff = await git(directory, [
          "diff", ...safeDiffOptions, "--patch", "--unified=3", "--word-diff=none",
          "--src-prefix=a/", "--dst-prefix=b/", ...comparison,
        ], signal, maxCodeReviewDiffBytes).catch(() => undefined)
        signal.throwIfAborted()
        if (!diff || Buffer.byteLength(diff) > maxCodeReviewDiffBytes || /^(?:Binary files .* differ|GIT binary patch)$/m.test(diff)) {
          return { changedPaths: paths }
        }
        return { changedPaths: paths, diff }
      },
    })
    retained = true
    return value
  } finally {
    if (!retained) {
      if (created) {
        await git(root, ["worktree", "remove", "--force", directory], AbortSignal.timeout(10_000)).catch(() => undefined)
        await git(root, ["update-ref", "-d", branchRef, baseRevision], AbortSignal.timeout(10_000)).catch(() => undefined)
      }
      await rmdir(directory).catch(() => undefined)
    }
  }
}
