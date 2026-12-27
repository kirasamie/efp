import { Effect } from "effect"
import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import { maxCodeVerificationMillis, type CodeReceipt, type CodeVerification } from "./code-receipt"
import type { CodeVerificationCommand } from "./code-verification-config"
import { runCodeVerificationCommand } from "./code-verification-process"
import { verifySavedCodeWorkspace } from "./code-workspace"

/** Evaluates one requested set of local checks and joins process cleanup on scope interruption. */
export function verifyCodeExecution(
  repoRoot: string,
  run: WorkflowRun,
  receipt: CodeReceipt,
  commands: readonly CodeVerificationCommand[],
  secrets: readonly string[],
  save: (snapshot: CodeVerification) => Effect.Effect<void, unknown>,
) {
  const task = Effect.sync(() => ({ cancel: new AbortController(), promise: undefined as Promise<CodeVerification> | undefined }))
  return Effect.acquireUseRelease(task, (owned) => Effect.promise(() => {
    const deadline = AbortSignal.timeout(maxCodeVerificationMillis)
    const signal = AbortSignal.any([owned.cancel.signal, deadline])
    const initial = receipt.verification
    const progress: CodeVerification["commands"][number][] = commands.map(({ label }) => ({ label, status: "pending" }))
    const startedAt = initial?.startedAt ?? Date.now()
    const failed = (failure: NonNullable<CodeVerification["failure"]>): CodeVerification => ({
      status: "failed", startedAt, finishedAt: Date.now(), failure, commands: progress,
    })
    const interrupted = () => failed(deadline.aborted ? "test-timeout" : "interrupted")

    owned.promise = (async (): Promise<CodeVerification> => {
      const verify = () => verifySavedCodeWorkspace(repoRoot, run, receipt, signal).catch(() => undefined)
      for (const [index, command] of commands.entries()) {
        if (signal.aborted) return interrupted()
        const directory = await verify()
        if (!directory) return signal.aborted ? interrupted() : failed("worktree-mismatch")
        const commandStartedAt = Date.now()
        progress[index] = { label: command.label, status: "running", startedAt: commandStartedAt }
        await Effect.runPromise(save({ status: "running", startedAt, commands: progress.slice() }))

        const result = await runCodeVerificationCommand(command, directory, signal, secrets)
        const passed = result.outcome === "exited" && result.exitCode === 0
        progress[index] = {
          ...progress[index],
          status: passed ? "passed" : "failed",
          finishedAt: Date.now(),
          ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
          ...(result.output === undefined ? {} : { output: result.output }),
        }
        if (signal.aborted) return interrupted()
        if (!(await verify())) return signal.aborted ? interrupted() : failed("worktree-mismatch")
        if (!passed) return failed(result.outcome === "unavailable" ? "test-unavailable" : "test-failed")
      }
      return { status: "passed", startedAt, finishedAt: Date.now(), commands: progress }
    })().catch(() => failed("test-unavailable"))
    return owned.promise
  }), (owned) => Effect.promise(async () => {
    owned.cancel.abort()
    await owned.promise
  }))
}
