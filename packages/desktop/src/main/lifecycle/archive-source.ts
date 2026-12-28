import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { link, lstat, mkdtemp, open, rmdir, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Context, Data, Effect, Layer } from "effect"
import { newerArchive, type ArchiveRelease } from "./archive-channel"

/** Network and disk failures never expose URLs, local paths or server responses in the UI. */
class Unavailable extends Data.TaggedError("ArchiveUnavailable")<{
  reason: "rate-limited" | "unavailable"
}> {}

/** The UI can request only the configured channel and the release previously offered to the user. */
export class ArchiveSource extends Context.Service<ArchiveSource, {
  readonly latest: Effect.Effect<ArchiveRelease | undefined, Unavailable>
  /** Saves a new ZIP in a fresh directory, or fails without touching the installed application. */
  readonly download: (release: ArchiveRelease, progress: (fraction: number) => void) => Effect.Effect<string, Unavailable>
}>()("@opencode/desktop/ArchiveSource") {}

const unavailable = (error: unknown) =>
  error instanceof Unavailable ? error : new Unavailable({ reason: "unavailable" })

/** Read an identity-encoded response under a strict byte limit and cancel unread data on failure. */
async function receive(url: URL, signal: AbortSignal, limit: number, write: (chunk: Uint8Array) => Promise<void>) {
  const response = await fetch(url, {
    signal, redirect: "error", credentials: "omit", cache: "no-store", headers: { "Accept-Encoding": "identity" },
  })
  const reader = response.body?.getReader()
  try {
    if (response.status === 429) throw new Unavailable({ reason: "rate-limited" })
    if (response.status !== 200 || !reader || Number(response.headers.get("content-length")) > limit ||
        (response.headers.get("content-encoding") ?? "identity") !== "identity")
      throw new Unavailable({ reason: "unavailable" })
    let bytes = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) return bytes
      bytes += value.byteLength
      if (bytes > limit) throw new Unavailable({ reason: "unavailable" })
      await write(value)
    }
  } finally {
    await reader?.cancel().catch(() => undefined)
  }
}

/** Resolve the configured HTTPS channel once. The manifest cannot supply a host, query or arbitrary path. */
export const archiveSource = (channel: string, version: string, arch: string, downloads: () => string) => {
  const latest = async (signal: AbortSignal) => {
    const data: Uint8Array[] = []
    await receive(new URL(`latest-${arch}.json`, channel),
      AbortSignal.any([signal, AbortSignal.timeout(15_000)]), 4096,
      async (chunk) => { data.push(chunk) })
    return newerArchive(Buffer.concat(data).toString("utf8"), version, arch)
  }

  /** Recheck withdrawal, require exact bytes on disk and mark Internet provenance before exposing a ZIP. */
  const save = async (release: ArchiveRelease, progress: (fraction: number) => void, signal: AbortSignal) => {
    const check = async () => {
      const current = await latest(signal)
      if (current?.archive !== release.archive || current.sha256 !== release.sha256 || current.size !== release.size)
        throw new Unavailable({ reason: "unavailable" })
    }
    await check()
    const root = downloads()
    if (!/^[a-z]:[\\/]/i.test(root)) throw new Unavailable({ reason: "unavailable" })
    const directory = await mkdtemp(join(root, `EFP-${release.version}-`))
    const partial = join(directory, "download.partial")
    const destination = join(directory, release.archive)
    const file = await open(partial, "wx").catch(async (error: unknown) => {
      await rmdir(directory).catch(() => undefined)
      throw error
    })
    try {
      try {
        let written = 0
        let percent = -1
        const total = await receive(new URL(release.archive, channel), signal, release.size, async (chunk) => {
          await file.writeFile(chunk)
          written += chunk.byteLength
          const next = Math.floor(100 * written / release.size)
          if (next !== percent) progress(next / 100)
          percent = next
        })
        if (total !== release.size) throw new Unavailable({ reason: "unavailable" })
        await file.sync()
      } finally {
        await file.close()
      }
      await check()
      const before = await lstat(partial, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(release.size))
        throw new Unavailable({ reason: "unavailable" })
      await writeFile(partial + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3\r\n", { signal })
      const hash = createHash("sha256")
      for await (const chunk of createReadStream(partial, { signal })) hash.update(chunk)
      const after = await lstat(partial, { bigint: true })
      if (hash.digest("hex") !== release.sha256 || !after.isFile() || after.ino !== before.ino ||
          after.dev !== before.dev || after.nlink !== 1n || after.size !== before.size)
        throw new Unavailable({ reason: "unavailable" })
      signal.throwIfAborted()
      // NTFS hard links retain the zone marker and fail if another file already has that name.
      await link(partial, destination)
      return destination
    } finally {
      await unlink(partial).catch(() => undefined)
      await rmdir(directory).catch(() => undefined)
    }
  }

  return Layer.succeed(ArchiveSource, ArchiveSource.of({
    latest: Effect.tryPromise({ try: latest, catch: unavailable }),
    download: (release, progress) => Effect.tryPromise({
      try: (signal) => save(release, progress, AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)])),
      catch: unavailable,
    }),
  }))
}
