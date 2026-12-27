import type { OpenCodeClient } from "@opencode/client/promise"
import { Effect } from "effect"
import { decodeSource, encodeSource, type Source } from "./editor-machine"

/** Keep the original API connection and directory for the life of one document. */
export type Target = { client: OpenCodeClient; directory: string; path: string }

type RequestFailure = "unavailable" | "readonly"
const request = <T>(run: (signal: AbortSignal) => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (): RequestFailure => "unavailable" })

/** Decode raw bytes rather than the lossy preview string used by the viewer. */
export const loadSource = Effect.fn("Workspace.loadSource")(function* (target: Target) {
  const data = yield* request((signal) =>
    target.client.file.read({ location: { directory: target.directory }, path: target.path }, { signal }),
  )
  const source = decodeSource(data)
  if (!source) return yield* Effect.fail("readonly" as const)
  return source
})

/** The server compares the hash of the exact opened bytes at commit time, never an editor-normalized string. */
export const saveSource = Effect.fn("Workspace.saveSource")(function* (target: Target, base: Source, draft: string) {
  const content = encodeSource({ ...base, text: draft })
  const encoder = new TextEncoder()
  if (!globalThis.crypto?.subtle || encoder.encode(content).length > 2 * 1024 * 1024)
    return yield* Effect.fail("unavailable" as const)
  const digest = yield* request(() => crypto.subtle.digest("SHA-256", encoder.encode(encodeSource(base))))
  const expectedSha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
  const response = yield* request((signal) => target.client.experimental.file.update({
    location: { directory: target.directory },
    path: target.path,
    payload: { expectedSha256, content },
  }, { signal }))
  if (response.data.status === "saved") return { status: "saved" as const }
  // A second read can queue behind project discovery and may already represent a different revision.
  const snapshot = response.data.content
  if (snapshot === undefined) return { status: "conflict" as const, disk: yield* loadSource(target) }
  const bytes = encoder.encode(snapshot)
  const disk = decodeSource(bytes)
  if (!disk || encodeSource(disk) !== snapshot) return yield* Effect.fail("readonly" as const)
  return { status: "conflict" as const, disk }
})
