import { createHash } from "node:crypto"
import { NodeServices } from "@effect/platform-node"
import { Context, Effect, FileSystem, Layer, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/** Git failures that are safe to return without local paths or subprocess output. */
export class GitWorkspaceError extends Schema.TaggedError<GitWorkspaceError>()("GitWorkspaceError", {
  code: Schema.Literals(["repo-not-available", "head-unborn", "git-unavailable", "git-timeout", "git-failed"]),
}) {}

/** Pin for the allowed worktree. A detached HEAD has no branch. */
export interface GitWorkspaceContext {
  readonly repoId: string
  readonly branch: string | null
  readonly baseRevision: string
}

/** Reads the current Git pin from the server-configured workspace. */
export class GitWorkspace extends Context.Service<
  GitWorkspace,
  {
    /** Identifies the configured worktree without depending on the current HEAD or Git executable. */
    identify(): Effect.Effect<string, GitWorkspaceError>
    read(): Effect.Effect<GitWorkspaceContext, GitWorkspaceError>
    /** Prepares a run-owned local branch at the approved base without checking it out. */
    prepare(input: { repoId: string; requestId: string; task: string; baseRevision: string }): Effect.Effect<string | undefined, GitWorkspaceError>
  }
>()("efp/workflow/GitWorkspace") {}

const gitDeadline = "5 seconds"
const branchPrefix = "refs/heads/"
const isCommitId = Schema.is(Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)))

/** Reconstructs the exact branch reserved at admission, independently of server settings after a restart. */
export function reservedWorkflowBranch(input: { repoId: string; requestId: string; task: string; baseRevision: string }) {
  const digest = createHash("sha256")
    .update(JSON.stringify([input.repoId, input.requestId, input.task, input.baseRevision]))
    .digest("hex")
  return "feature/workflow_" + digest
}

/** Supplies a bounded, read-only view over a worktree selected in server configuration. */
export function gitWorkspaceLayer(root: string | undefined, baseBranch?: string): Layer.Layer<GitWorkspace> {
  return Layer.effect(
    GitWorkspace,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fs = yield* FileSystem.FileSystem

      // Give Git its usual platform environment without provider credentials or parent Git overrides.
      const excludedEnv = /^(?:GIT_|(?:EFP_(?:DEVELOPER|REVIEWER)_)?AI_API_KEY$|EFP_WORKFLOW_OPENCODE_PASSWORD$|EFP_LANGFUSE_(?:PUBLIC|SECRET)_KEY$)/i
      const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !excludedEnv.test(key))),
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
      }

      const realPath = (path: string) =>
        fs.realPath(path).pipe(Effect.mapError(() => new GitWorkspaceError({ code: "repo-not-available" })))

      /** Canonicalizes the configured path before hashing or passing it to Git. */
      const workspaceRoot = Effect.fnUntraced(function* () {
        if (!root?.trim()) return yield* new GitWorkspaceError({ code: "repo-not-available" })

        return yield* realPath(root)
      })
      const repoId = (workspace: string) => createHash("sha256").update(workspace).digest("hex")

      /** Owns the child process for the full read and closes it on interruption. */
      const git = Effect.fnUntraced(
        function* (workspace: string, args: ReadonlyArray<string>, input?: string) {
          const handle = yield* spawner.spawn(
            ChildProcess.make(
              "git",
              ["--no-pager", "--no-optional-locks", "--no-replace-objects", "-C", workspace,
                // The operator may explicitly pin a workspace owned by another local account.
                "-c", "safe.directory=" + workspace.replaceAll("\\", "/"),
                "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
                ...args],
              {
                env,
                stdin: input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(input)),
                stderr: "ignore",
                windowsHide: true,
                detached: false,
                killSignal: "SIGKILL",
              },
            ),
          )
          const output = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          const code = yield* handle.exitCode
          return { code, output: output.replace(/[\r\n]+$/, "") }
        },
        Effect.scoped,
        Effect.mapError(
          (error) =>
            new GitWorkspaceError({
              code:
                error.reason._tag === "NotFound" || error.reason._tag === "PermissionDenied"
                  ? "git-unavailable"
                  : "git-failed",
            }),
        ),
      )

      const symbolicHead = Effect.fnUntraced(function* (workspace: string) {
        const head = yield* git(workspace, ["symbolic-ref", "--quiet", "HEAD"])
        if (head.code === 1) return null
        if (head.code !== 0 || !head.output.startsWith(branchPrefix)) {
          return yield* new GitWorkspaceError({ code: "git-failed" })
        }
        return head.output
      })

      const baseRef = baseBranch === undefined ? undefined : branchPrefix + baseBranch
      const read = Effect.fn("GitWorkspace.read")(
        function* () {
          const workspace = yield* workspaceRoot()
          const topLevel = yield* git(workspace, ["rev-parse", "--show-toplevel"])
          if (topLevel.code !== 0 || !topLevel.output || (yield* realPath(topLevel.output)) !== workspace) {
            return yield* new GitWorkspaceError({ code: "repo-not-available" })
          }

          const ref = baseRef ?? (yield* symbolicHead(workspace))
          const revision = yield* git(workspace, [
            "rev-parse",
            "--quiet",
            "--verify",
            "--end-of-options",
            `${ref ?? "HEAD"}^{commit}`,
          ])
          // Recheck the symbolic ref so a concurrent checkout cannot mix branch and revision.
          if (!baseRef && (yield* symbolicHead(workspace)) !== ref)
            return yield* new GitWorkspaceError({ code: "git-failed" })
          if (revision.code === 1 && ref !== null) return yield* new GitWorkspaceError({ code: "head-unborn" })
          if (revision.code !== 0 || !isCommitId(revision.output))
            return yield* new GitWorkspaceError({ code: "git-failed" })

          return {
            repoId: repoId(workspace),
            branch: ref?.slice(branchPrefix.length) ?? null,
            baseRevision: revision.output,
          }
        },
        Effect.timeoutOrElse({
          duration: gitDeadline,
          orElse: () => Effect.fail(new GitWorkspaceError({ code: "git-timeout" })),
        }),
      )

      const prepare = Effect.fn("GitWorkspace.prepare")(
        function* (input: { repoId: string; requestId: string; task: string; baseRevision: string }) {
          if (!baseRef) return
          const workspace = yield* workspaceRoot()
          if (repoId(workspace) !== input.repoId || !isCommitId(input.baseRevision))
            return yield* new GitWorkspaceError({ code: "git-failed" })

          const branch = reservedWorkflowBranch(input)
          const ref = branchPrefix + branch
          const prior = yield* git(workspace, ["show-ref", "--hash", "--verify", ref])
          const expected = input.baseRevision
          if (prior.code === 0 && prior.output !== expected)
            return yield* new GitWorkspaceError({ code: "git-failed" })

          const operation = prior.code === 0 ? "verify" : "create"
          const result = yield* git(workspace, [
            "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
            "update-ref", "--stdin",
          ], `verify ${baseRef} ${expected}\n${operation} ${ref} ${expected}\n`)
          if (result.code !== 0) return yield* new GitWorkspaceError({ code: "git-failed" })
          return branch
        },
        Effect.timeoutOrElse({
          duration: gitDeadline,
          orElse: () => Effect.fail(new GitWorkspaceError({ code: "git-timeout" })),
        }),
      )

      return GitWorkspace.of({ identify: () => Effect.map(workspaceRoot(), repoId), read, prepare })
    }),
  ).pipe(Layer.provide(NodeServices.layer))
}
