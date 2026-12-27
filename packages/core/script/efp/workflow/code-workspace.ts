import { execFile } from "node:child_process"
import { lstat, mkdtemp, readFile, realpath, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { promisify } from "node:util"
import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import { maxCodeReviewDiffBytes, type CodeReceipt } from "./code-receipt"

const exec = promisify(execFile)
const maxFileBytes = 96 * 1024
const gitObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const safeDiffOptions = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--no-renames", "--ignore-submodules=none"]
const patchOptions = ["--patch", "--unified=3", "--word-diff=none", "--src-prefix=a/", "--dst-prefix=b/"]
const codeRunId = /^[0-9a-z-]{1,80}$/i
const worktreePrefix = (runId: string) => "efp-code-" + runId + "-"
const preparedBranch = /^feature\/workflow_[0-9a-f]{64}$/
const branchFor = (runId: string) => "feature/workflow_code_" + runId.toLowerCase().replaceAll("-", "_")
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

/** Runs a fixed internal Git operation with hooks, filesystem monitor and remote protocols disabled. */
const runGit = async (directory: string, args: readonly string[], signal: AbortSignal, maxBuffer = 8 * 1024 * 1024) =>
  (await exec("git", [
    "--no-pager", "--no-replace-objects", "--no-optional-locks", "-C", directory,
    "-c", "safe.directory=" + directory.replaceAll("\\", "/"),
    "-c", "core.longpaths=true",
    "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false",
    ...args,
  ], {
    env: gitEnvironment(), signal, maxBuffer, windowsHide: true,
    timeout: args[0] === "restore" || (args[0] === "worktree" && args[1] === "remove") ? 60_000 : 10_000,
  })).stdout

/** Checks a real run-owned temporary worktree against the retained patch before and after tests. */
export async function verifySavedCodeWorkspace(
  repoRoot: string,
  run: WorkflowRun,
  receipt: CodeReceipt,
  signal: AbortSignal,
) {
  if (!codeRunId.test(run.runId) || !receipt.worktree || !receipt.diff || !gitObjectId.test(run.baseRevision) ||
      receipt.revision !== run.baseRevision ||
      (receipt.branch !== branchFor(run.runId) &&
        (!run.branch || !preparedBranch.test(run.branch) || receipt.branch !== run.branch))) {
    throw new Error("Missing verified patch evidence")
  }

  const [directory, temporary, root] = await Promise.all([realpath(receipt.worktree), realpath(tmpdir()), realpath(repoRoot)])
  if (directory !== receipt.worktree || dirname(directory) !== temporary || !basename(directory).startsWith(worktreePrefix(run.runId)) ||
      !(await lstat(receipt.worktree)).isDirectory()) throw new Error("Invalid retained worktree")

  const git = (path: string, args: readonly string[], maxBuffer?: number) => runGit(path, args, signal, maxBuffer)
  const commonDirectory = async (path: string) =>
    realpath(resolve(path, (await git(path, ["rev-parse", "--git-common-dir"])).trim()))
  const [rootGit, worktreeGit, head, branch, difference, unstaged, untracked] = await Promise.all([
    commonDirectory(root),
    commonDirectory(directory),
    git(directory, ["rev-parse", "--verify", "HEAD"]),
    git(directory, ["symbolic-ref", "--short", "HEAD"]),
    git(directory, ["diff", ...safeDiffOptions, "--cached", ...patchOptions, run.baseRevision, "--"], maxCodeReviewDiffBytes),
    git(directory, ["diff", ...safeDiffOptions, "--name-only", "-z", "--"]),
    git(directory, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ])
  if (rootGit !== worktreeGit || directory === root || head.trim() !== run.baseRevision || branch.trim() !== receipt.branch ||
      difference !== receipt.diff || unstaged !== "" || untracked !== "") throw new Error("Retained worktree has changed")
  return directory
}

/** Reuses a run reservation when present. Only a branch created here may be removed on failure. */
export async function withCodeWorkspace<A>(
  repoRoot: string,
  baseRevision: string,
  runId: string,
  use: (workspace: CodeWorkspace) => Promise<A>,
  signal: AbortSignal,
  reservedBranch?: string,
  recoveryDirectory?: string,
): Promise<A> {
  if (!gitObjectId.test(baseRevision) || !codeRunId.test(runId)) throw new Error("Invalid worktree identity")

  if (reservedBranch !== undefined && !preparedBranch.test(reservedBranch)) throw new Error("Invalid branch reservation")
  const root = await realpath(repoRoot)
  const git = (directory: string, args: readonly string[], activeSignal = signal, maxBuffer?: number) =>
    runGit(directory, args, activeSignal, maxBuffer)

  const config = await git(root, ["config", "--list", "--name-only"])
  if (config.split(/\r?\n/).some((key) => /^filter\..+\.(?:clean|smudge|process)$/i.test(key)))
    throw new Error("Git repository config enables an external checkout filter")
  const branch = reservedBranch ?? branchFor(runId)
  const branchRef = "refs/heads/" + branch
  const temporary = await realpath(tmpdir())
  // An abrupt process exit can leave a clean linked checkout. Never remove modified or unrelated files.
  if (recoveryDirectory && await lstat(recoveryDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })) {
    const path = await realpath(recoveryDirectory)
    if (path !== recoveryDirectory || dirname(path) !== temporary || !basename(path).startsWith(worktreePrefix(runId)) ||
        path === root || (await git(path, ["symbolic-ref", "HEAD"])).trim() !== branchRef ||
        (await git(path, ["rev-parse", "--verify", "HEAD"])).trim() !== baseRevision ||
        (await git(path, ["status", "--porcelain", "--ignored", "--untracked-files=all"])).length)
      throw new Error("Uncertain previous checkout")
    await git(root, ["worktree", "remove", path])
    if (reservedBranch === undefined) await git(root, ["update-ref", "-d", branchRef, baseRevision])
  }
  const directory = await realpath(await mkdtemp(join(temporary, worktreePrefix(runId))))
  let created = false
  let registering = false
  let retained = false
  try {
    if (reservedBranch === undefined) {
      await git(root, ["update-ref", branchRef, baseRevision, "0".repeat(baseRevision.length)])
      created = true
    } else if ((await git(root, ["rev-parse", "--verify", branchRef])).trim() !== baseRevision) {
      throw new Error("Reserved branch has moved")
    }
    // Let Git finish the short registration even if cancellation arrives. Populating
    // a large tree can then be interrupted without leaving Git's initialization lock.
    signal.throwIfAborted()
    registering = true
    await git(root, ["worktree", "add", "--no-checkout", directory, branch], AbortSignal.timeout(10_000))
    registering = false
    if ((await git(directory, ["rev-parse", "--verify", "HEAD"])).trim() !== baseRevision)
      throw new Error("Worktree checkout does not match the admitted revision")
    await git(directory, ["restore", "--source=" + baseRevision, "--staged", "--worktree", "--", "."])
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
        const diff = await git(directory, ["diff", ...safeDiffOptions, ...patchOptions, ...comparison],
          signal, maxCodeReviewDiffBytes).catch(() => undefined)
        signal.throwIfAborted()
        if (!diff || Buffer.byteLength(diff) > maxCodeReviewDiffBytes || /^(?:Binary files .* differ|GIT binary patch)$/m.test(diff)) {
          return { changedPaths: paths }
        }
        return { changedPaths: paths, diff }
      },
    })
    signal.throwIfAborted()
    retained = true
    return value
  } finally {
    if (!retained) {
      // The execution deadline is 100s and recovery starts at 150s. Bound the entire
      // cleanup and preserve the branch if removal or ownership is uncertain.
      const cleanup = AbortSignal.timeout(30_000)
      const registrations = async () => {
        const output = await git(root, ["worktree", "list", "--porcelain", "-z"], cleanup)
        return output.split("\0\0").filter(Boolean).map((record) => record.split("\0"))
      }
      const release = async () => {
        const atPath = (row: string[]) => row[0]?.startsWith("worktree ") && resolve(row[0].slice(9)) === directory
        const ownedBranch = (row: string[]) => row.includes("branch " + branchRef)
        const rows = await registrations()
        const entry = rows.find(atPath)
        // A timed-out add can still complete on Windows after the client exits.
        if (registering && !entry) return
        if (entry) {
          if (!ownedBranch(entry) || !entry.includes("HEAD " + baseRevision) || await realpath(directory) !== directory) return
          await git(root, ["worktree", "remove", "--force", directory], cleanup)
        }
        if (created && !(entry ? await registrations() : rows).some(ownedBranch))
          await git(root, ["update-ref", "-d", branchRef, baseRevision], cleanup)
      }
      await release().catch(() => undefined)
      if (!registering) await rmdir(directory).catch(() => undefined)
    }
  }
}
