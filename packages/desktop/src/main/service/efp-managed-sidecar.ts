import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomBytes } from "node:crypto"
import type { EfpDesktopAutoModels } from "@opencode/schema/efp-desktop-runtime"
import { Effect, Option, Redacted, Schema } from "effect"
import { startDesktopModelBroker } from "../efp-provider/broker"

const ReadyLine = Schema.fromJsonString(Schema.Struct({ url: Schema.String }))
const decodeReady = Schema.decodeUnknownOption(ReadyLine)

type ApprovedModel = {
  readonly modelId: string
  readonly modelIds?: ReadonlyArray<string>
  readonly autoModels?: EfpDesktopAutoModels
  readonly autoWorkerModels?: EfpDesktopAutoModels
  readonly autoReviewModels?: EfpDesktopAutoModels
  readonly revision: string
}

/** Owns the broker and an EFP-only CLI whose HTTP listener closes when its stdin lease ends. */
export const startEfpManagedSidecar = Effect.fnUntraced(function* (
  command: readonly string[],
  approved: ApprovedModel,
) {
  const broker = yield* startDesktopModelBroker
  const [executable, ...args] = command
  if (!executable) return yield* Effect.fail(new Error("EFP sidecar command is unavailable"))

  const password = randomBytes(32).toString("base64url")
  const child = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        spawn(
          executable,
          [...args, "serve", "--stdio", "--efp-desktop-broker", "--hostname", "127.0.0.1", "--port", "0"],
          {
            windowsHide: true,
            stdio: "pipe",
            env: { ...process.env, OPENCODE_PASSWORD: password },
          },
        ),
      catch: () => new Error("Could not start the EFP sidecar"),
    }),
    (process) => Effect.promise(() => closeLease(process)),
  )
  // A startup failure can close the child before its async write completes.
  child.stdin.on("error", ignore)
  child.stderr.resume()
  const url = yield* Effect.tryPromise({
    try: (signal) =>
      readReady(
        child,
        {
          url: broker.url,
          token: Redacted.value(broker.token),
          ...approved,
        },
        signal,
      ),
    catch: () => new Error("EFP sidecar startup failed"),
  }).pipe(
    Effect.timeoutOrElse({
      duration: "45 seconds",
      orElse: () => Effect.fail(new Error("EFP sidecar readiness timed out")),
    }),
  )
  return { url, password, managedRevision: approved.revision }
})

/** Reads only the first bounded readiness frame and keeps draining stdout afterward. */
function readReady(
  child: ChildProcessWithoutNullStreams,
  bootstrap: ApprovedModel & { readonly url: string; readonly token: string },
  signal: AbortSignal,
) {
  return new Promise<string>((resolve, reject) => {
    let chunks = Buffer.alloc(0)
    const cleanup = () => {
      child.stdout.off("data", data)
      child.off("error", failed)
      child.off("close", failed)
      signal.removeEventListener("abort", failed)
      child.stdout.resume()
    }
    const failed = () => {
      cleanup()
      reject(new Error("Cannot read EFP sidecar readiness"))
    }
    const data = (chunk: Buffer) => {
      const newline = chunk.indexOf(10)
      const first = newline < 0 ? chunk : chunk.subarray(0, newline)
      if (chunks.length + first.length > 1024) return failed()
      chunks = Buffer.concat([chunks, first])
      if (newline < 0) return
      const ready = decodeReady(chunks.toString("utf8"))
      if (Option.isNone(ready)) return failed()
      const origin = URL.parse(ready.value.url)
      if (
        !origin ||
        origin.protocol !== "http:" ||
        origin.hostname !== "127.0.0.1" ||
        !origin.port ||
        origin.origin !== ready.value.url
      )
        return failed()
      cleanup()
      resolve(origin.origin)
    }
    child.once("error", failed)
    child.once("close", failed)
    child.stdout.on("data", data)
    signal.addEventListener("abort", failed, { once: true })
    if (signal.aborted) return failed()
    child.stdin.write(JSON.stringify(bootstrap) + "\n", (error) => {
      if (error) failed()
    })
  })
}

/** Lets the CLI release its database on EOF and bounds the shutdown of an unresponsive process. */
export function closeLease(child: ChildProcessWithoutNullStreams) {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    const finish = () => {
      clearTimeout(timer)
      clearTimeout(hardDeadline)
      child.off("close", finish)
      resolve()
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
    const hardDeadline = setTimeout(finish, 4500)
    child.once("close", finish)
    child.stdin.end()
  })
}

function ignore() {}
