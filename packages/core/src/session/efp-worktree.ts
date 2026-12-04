import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import type { EfpWorktree } from "@opencode/schema/session-event"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { createHash } from "node:crypto"
import { gitExecutable } from "../util/git-executable.js"

const localEnvironment =
  /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|LOCALAPPDATA)$/i
const revisionPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

/** Captures the exact local Git root and current commit without inheriting agent or provider secrets. */
export function readEfpWorktree(
  fs: FSUtil.Interface,
  processRunner: AppProcess.Interface,
  directory: string,
): Effect.Effect<EfpWorktree | undefined> {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => localEnvironment.test(key))),
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  }

  return Effect.gen(function* () {
    const run = (cwd: string, args: readonly string[]) =>
      processRunner.run(
        ChildProcess.make(gitExecutable(), ["--no-pager", "--no-optional-locks", "--no-replace-objects", ...args], {
          cwd,
          env,
          extendEnv: false,
          windowsHide: true,
          stdin: "ignore",
        }),
        { maxOutputBytes: 16_384, maxErrorBytes: 0 },
      )
    const root = yield* fs.realPath(directory)
    const top = yield* run(root, ["rev-parse", "--show-toplevel"])
    if (top.exitCode !== 0 || top.stdoutTruncated) return undefined
    const path = top.stdout.toString("utf8").replace(/[\r\n]+$/, "")
    if (!path || (yield* fs.realPath(path)) !== root) return undefined
    const head = yield* run(root, ["rev-parse", "--quiet", "--verify", "--end-of-options", "HEAD^{commit}"])
    const revision = head.stdout.toString("utf8").trim()
    if (head.exitCode !== 0 || head.stdoutTruncated || !revisionPattern.test(revision)) return undefined
    return { repoId: createHash("sha256").update(root).digest("hex"), revision }
  }).pipe(
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed(() => undefined),
  )
}
