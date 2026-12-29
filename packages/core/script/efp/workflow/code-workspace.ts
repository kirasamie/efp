import { execFile } from "node:child_process"
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { promisify } from "node:util"
import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import { maxCodeReviewDiffBytes, type CodeReceipt } from "./code-receipt"
import { isCodeSourcePath, isNewCodeSourcePath } from "./code-source-path"

export { isCodeSourcePath }

const exec = promisify(execFile)
const maxFileBytes = 96 * 1024
const gitObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const safeDiffOptions = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--no-renames", "--ignore-submodules=none"]
const patchOptions = ["--patch", "--unified=3", "--word-diff=none", "--src-prefix=a/", "--dst-prefix=b/"]
const codeRunId = /^[0-9a-z-]{1,80}$/i
const worktreePrefix = (runId: string) => "efp-code-" + runId + "-"
const preparedBranch = /^feature\/workflow_[0-9a-f]{64}$/
const branchFor = (runId: string) => "feature/workflow_code_" + runId.toLowerCase().replaceAll("-", "_")

/** Provides bounded source access and fixed verification in one isolated Git worktree. */
export interface CodeWorkspace {
  readonly directory: string
  readonly branch: string
  files(): Promise<readonly string[]>
  read(path: string): Promise<string | undefined>
  /** Checks an explicit creation candidate, without authorizing future writes to the path. */
  canCreate?(path: string): Promise<boolean>
  apply(files: readonly { readonly path: string; readonly content: string }[]): Promise<readonly string[]>
  /** Verifies an immutable tree of the staged files and returns a complete text preview when possible. */
  verify(): Promise<{ readonly changedPaths: readonly string[]; readonly diff?: string; readonly tree?: string }>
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
    ...(args[0] === "checkout-index" ? ["-c", "checkout.workers=4"] : []),
    ...args,
  ], {
    env: gitEnvironment(), signal, maxBuffer, windowsHide: true,
    timeout: args[0] === "checkout-index" ? 210_000
      : args[0] === "restore" || (args[0] === "worktree" && args[1] === "remove") ? 60_000 : 10_000,
  })).stdout

/** Read the immutable proposal, never the operator's subsequently edited working copy. */
export async function previousCodeSource(root: string, tree: string, path: string, signal: AbortSignal) {
  if (!gitObjectId.test(tree) || !isCodeSourcePath(path)) throw new Error("Invalid repair input")
  const contents = await runGit(root, ["show", "--no-ext-diff", "--no-textconv", tree + ":" + path], signal, maxFileBytes)
  if (!contents || contents.includes("\0") || contents.includes("\uFFFD")) throw new Error("Invalid repair source")
  return contents
}

/** Keep linked checkouts in the same backup as runs.sqlite. Only Compose has this fixed layout. */
async function checkoutParent(root: string) {
  const parent = process.env.EFP_WORKFLOW_WORKTREES
  if (parent === undefined) return realpath(tmpdir())
  if (process.platform !== "linux" || root !== "/workspace" || parent !== "/data/worktrees" ||
      process.env.EFP_WORKFLOW_DB !== "/data/runs.sqlite" || await realpath("/data") !== "/data")
    throw new Error("Invalid Workflow storage layout")

  await mkdir(parent, { recursive: true, mode: 0o700 })
  const info = await lstat(parent)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || await realpath(parent) !== parent)
    throw new Error("Invalid Workflow checkout storage")
  return parent
}

/** Checks a real run-owned worktree against the retained patch before and after tests. */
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

  const [directory, root] = await Promise.all([realpath(receipt.worktree), realpath(repoRoot)])
  const parent = await checkoutParent(root)
  if (directory !== receipt.worktree || dirname(directory) !== parent || !basename(directory).startsWith(worktreePrefix(run.runId)) ||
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
  beforeCheckout?: (directory: string) => Promise<void>,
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
  const parent = await checkoutParent(root)
  // An abrupt process exit can leave a clean linked checkout. Never remove modified or unrelated files.
  if (recoveryDirectory && await lstat(recoveryDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })) {
    const path = await realpath(recoveryDirectory)
    if (path !== recoveryDirectory || dirname(path) !== parent || !basename(path).startsWith(worktreePrefix(runId)) ||
        path === root || (await git(path, ["symbolic-ref", "HEAD"])).trim() !== branchRef ||
        (await git(path, ["rev-parse", "--verify", "HEAD"])).trim() !== baseRevision ||
        (await git(path, ["status", "--porcelain", "--ignored", "--untracked-files=all"])).length)
      throw new Error("Uncertain previous checkout")
    await git(root, ["worktree", "remove", path])
    if (reservedBranch === undefined) await git(root, ["update-ref", "-d", branchRef, baseRevision])
  }
  const directory = await mkdtemp(join(parent, worktreePrefix(runId)))
  if (await realpath(directory) !== directory) throw new Error("Invalid checkout location")
  let created = false
  let registering = false
  let preparing = true
  let retained = false
  const written = new Map<string, string>()

  /** Never discard or overwrite an unrelated edit, including untracked and ignored files. */
  const ownedChanges = async (active: AbortSignal, cleaning = false) => {
    const status = await git(directory, [
      "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored", "--ignore-submodules=none",
    ], active)
    if (cleaning && preparing && !written.size) {
      // The new index was populated separately, before any file was copied. A missing file
      // is expected during checkout. Modified, foreign or staged content is never discarded.
      if (status.split("\0").every((record) => !record || record.startsWith(" D"))) return true
      const entries = await readdir(directory)
      return entries.length === 1 && entries[0] === ".git" && !(await git(directory, ["ls-files", "--stage"], active))
    }
    const allowed = cleaning ? ["M ", " M", "A ", "??"] : ["M ", "A "]
    for (const record of status.split("\0")) {
      if (!record) continue
      if (!written.has(record.slice(3)) || !allowed.includes(record.slice(0, 2))) return false
    }
    for (const [path, content] of written) {
      const target = resolve(directory, path)
      const info = await lstat(target)
      if (!info.isFile() || info.nlink !== 1 || info.size !== Buffer.byteLength(content) ||
          await realpath(target) !== target || !(await readFile(target, { signal: active })).equals(Buffer.from(content))) return false
    }
    return true
  }
  try {
    if (reservedBranch === undefined) {
      await git(root, ["update-ref", branchRef, baseRevision, "0".repeat(baseRevision.length)])
      created = true
    } else if ((await git(root, ["rev-parse", "--verify", branchRef])).trim() !== baseRevision) {
      throw new Error("Reserved branch has moved")
    }
    // Record the path before registration so an interrupted host can locate its checkout.
    await beforeCheckout?.(directory)
    signal.throwIfAborted()
    registering = true
    // On Windows a cold checkout of this repository takes longer than the small Git queries.
    await git(root, ["worktree", "add", "--no-checkout", directory, branch], AbortSignal.timeout(15_000))
    registering = false
    signal.throwIfAborted()
    const checkout = AbortSignal.any([signal, AbortSignal.timeout(225_000)])
    if ((await git(directory, ["rev-parse", "--verify", "HEAD"], checkout)).trim() !== baseRevision)
      throw new Error("Worktree checkout does not match the admitted revision")
    await git(directory, ["read-tree", baseRevision], checkout)
    await git(directory, ["checkout-index", "--all", "--index"], checkout)
    preparing = false
    signal.throwIfAborted()
    // Keep the entire index for exact selections. Only the analyst's discovery list is truncated.
    const tracked = new Set<string>()
    const names = new Map<string, string | null>()
    for (const row of (await git(directory, ["ls-files", "--stage", "-z"])).split("\0")) {
      if (!row) continue
      const path = row.slice(row.indexOf("\t") + 1)
      for (let part = path; part; part = part.slice(0, Math.max(0, part.lastIndexOf("/")))) {
        const key = part.toLowerCase()
        if (names.get(key) === part) break
        names.set(key, names.has(key) ? null : part)
      }
      if (/^100(?:644|755) [0-9a-f]+ 0\t/.test(row) && isCodeSourcePath(path)) tracked.add(path)
    }

    /** Reject ambiguous names, links and parents that did not belong to the admitted checkout. */
    const targetFor = async (path: string, creating: boolean) => {
      if (!(creating ? isNewCodeSourcePath(path) : isCodeSourcePath(path))) return
      let parent = directory
      let relativeName = ""
      for (const part of path.split("/")) {
        relativeName = relativeName ? relativeName + "/" + part : part
        const missing = creating && relativeName === path
        const canonical = names.get(relativeName.toLowerCase())
        if (missing ? canonical !== undefined : canonical !== relativeName) return
        const info = await lstat(parent).catch(() => undefined)
        if (!info?.isDirectory() || await realpath(parent) !== parent) return
        const matches = (await readdir(parent)).filter((name) => name.toLowerCase() === part.toLowerCase())
        if (missing ? matches.length : matches.length !== 1 || matches[0] !== part) return
        parent = resolve(parent, part)
      }
      return relative(directory, parent).split(/[\\/]/)[0] !== ".." ? parent : undefined
    }

    const file = async (path: string) => {
      if (!tracked.has(path)) return
      const target = await targetFor(path, false)
      if (!target) return
      const info = await lstat(target).catch(() => undefined)
      return info?.isFile() && info.nlink === 1 && info.size <= maxFileBytes ? target : undefined
    }

    /** Check the live index as well as the checkout. Only exit 1 conclusively means not ignored. */
    const canCreate = async (path: string) => {
      signal.throwIfAborted()
      if (!await targetFor(path, true)) return false
      if (await git(directory, ["ls-files", "-z", "--", ":(icase,literal)" + path])) return false
      return git(directory, ["check-ignore", "--no-index", "--quiet", "--", path]).then(
        () => false,
        (error: { code?: number }) => {
          if (error.code === 1) return true
          throw error
        },
      )
    }

    const value = await use({
      directory,
      branch,
      canCreate,
      async files() {
        return Array.from(tracked).filter((path) => path.length < 180).slice(0, 8_000)
      },
      async read(path) {
        signal.throwIfAborted()
        const target = await file(path)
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
        const unique = new Set(changes.map(({ path }) => path.toLowerCase()))
        if (!changes.length || changes.length > 12 || unique.size !== changes.length ||
            new Set([...written.keys(), ...changes.map(({ path }) => path)]).size > 12) throw new Error("Invalid patch size")
        const writes = []
        for (const change of changes) {
          signal.throwIfAborted()
          const existing = tracked.has(change.path)
          if (change.content.includes("\0") || Buffer.byteLength(change.content) > maxFileBytes ||
              !(existing ? await file(change.path) : await canCreate(change.path)))
            throw new Error("Invalid patch path or content")
          writes.push({ existing, change })
        }
        if (!await ownedChanges(signal)) throw new Error("Invalid patch workspace")
        for (const { existing, change } of writes) {
          signal.throwIfAborted()
          if (!existing && !await canCreate(change.path)) throw new Error("Invalid patch path or content")
          // Recheck the parent after Git calls and verify the opened file before writing any bytes.
          const target = existing ? await file(change.path) : await targetFor(change.path, true)
          if (!target) throw new Error("Invalid patch path or content")
          const handle = await open(target, existing ? "r+" : "wx")
          try {
            const info = await handle.stat()
            const current = await lstat(target)
            if (!current.isFile() || info.nlink !== 1 || info.dev !== current.dev || info.ino !== current.ino ||
                await realpath(target) !== target) throw new Error("Invalid patch path or content")
            if (existing) await handle.truncate(0)
            await handle.writeFile(change.content, { encoding: "utf8", signal })
          } finally {
            await handle.close()
          }
          written.set(change.path, change.content)
        }
        await git(directory, ["--literal-pathspecs", "add", "--", ...written.keys()])
        return (await git(directory, ["diff", ...safeDiffOptions, "--cached", "--name-only", "-z", baseRevision, "--"]))
          .split("\0").filter(Boolean)
      },
      async verify() {
        if (!written.size) throw new Error("No patch prepared")
        if (!await ownedChanges(signal)) throw new Error("Unexpected workspace changes")
        const tree = (await git(directory, ["write-tree"])).trim()
        if (!gitObjectId.test(tree)) throw new Error("Invalid staged tree")
        const comparison = [baseRevision, tree, "--"]
        const paths = (await git(directory, ["diff", ...safeDiffOptions, "--name-only", "-z", ...comparison]))
          .split("\0").filter(Boolean)
        if (!paths.length || paths.some((path) => !written.has(path))) throw new Error("Unexpected staged files")

        await git(directory, ["diff", ...safeDiffOptions, "--check", ...comparison])
        await git(directory, ["diff", ...safeDiffOptions, "--check", "--"])

        // A missing full preview remains unavailable; never expose truncated or binary output.
        const diff = await git(directory, ["diff", ...safeDiffOptions, ...patchOptions, ...comparison],
          signal, maxCodeReviewDiffBytes).catch(() => undefined)
        signal.throwIfAborted()
        if (!diff || Buffer.byteLength(diff) > maxCodeReviewDiffBytes || /^(?:Binary files .* differ|GIT binary patch)$/m.test(diff)) {
          return { changedPaths: paths }
        }
        return { changedPaths: paths, diff, tree }
      },
    })
    signal.throwIfAborted()
    retained = true
    return value
  } finally {
    if (!retained) {
      // Bound the entire cleanup and preserve the branch if ownership is uncertain.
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
          if (!await ownedChanges(cleanup, true)) return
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
