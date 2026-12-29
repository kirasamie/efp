import { Schema } from "effect"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, rmdir, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { extractWebArtifact } from "./archive"
import { inspectWebBuild, WebSourceChanged } from "./release"

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const Archive = Schema.Struct({
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  manifest: digest,
  sha256: digest,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 22, maximum: 128 * 1024 * 1024 })),
})
type Archive = typeof Archive.Type
const decodeArchive = Schema.decodeUnknownSync(Archive)
const decodePointer = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  kind: Schema.Literal("efp-web-compose"),
  protocol: Schema.Literal(1),
  current: Schema.NullOr(Archive),
  previous: Schema.optionalKey(Schema.NullOr(Archive)),
})))

const pointer = (root: string) => join(root, "current.json")
const archive = (root: string, item: Archive) => join(root, item.sha256 + ".zip")
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
const stat = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error
})

async function checkRoot(root: string) {
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink() || relative(root, await realpath(root)))
    throw new Error("Invalid Web update directory")
}

/** Read the opened regular file only up to the checked size, even if a mount is replaced. */
async function read(path: string, limit: number) {
  const entry = await lstat(path)
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size > limit)
    throw new Error("Invalid Web feed file")
  const file = await open(path, "r")
  try {
    const info = await file.stat()
    if (entry.dev !== info.dev || entry.ino !== info.ino || entry.size !== info.size)
      throw new Error("Web feed changed")
    const data = Buffer.alloc(info.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset)
      if (!bytesRead) throw new Error("Short Web feed read")
      offset += bytesRead
    }
    if ((await file.stat()).size !== data.length) throw new Error("Invalid Web feed size")
    return data
  } finally {
    await file.close()
  }
}

/** Absence means no deployment instruction. An explicit null selects the client baked into the image. */
export async function readComposePointer(root: string) {
  await checkRoot(root)
  if (!await stat(pointer(root))) return
  const head = decodePointer((await read(pointer(root), 4096)).toString("utf8"))
  if (head.previous !== undefined && head.current?.revision === head.previous?.revision)
    throw new Error("Invalid rollback target")
  return head
}

async function verified(root: string, item: Archive) {
  const bytes = await read(archive(root, item), item.bytes)
  if (bytes.length !== item.bytes || hash(bytes) !== item.sha256) throw new Error("Unexpected Web ZIP")
  return bytes
}

/** Operator diagnostics must not report a live but no longer restartable cached client as delivered. */
export async function inspectComposePointer(root: string) {
  const choice = await readComposePointer(root)
  if (!choice) return
  if (choice.current) await verified(root, choice.current)
  if (choice.previous) await verified(root, choice.previous)
  if (JSON.stringify(await readComposePointer(root)) !== JSON.stringify(choice))
    throw new Error("Web feed changed")
  return choice
}

/** The gateway serves a private verified snapshot and never resolves asset paths against the host mount. */
export async function loadComposeBuild(root: string, item: Archive) {
  const bytes = await verified(root, item)
  const path = await mkdtemp(join(tmpdir(), "efp-web-client-"))
  const dispose = () => rm(path, { recursive: true, force: true, maxRetries: 3 })
  try {
    await extractWebArtifact(bytes, path)
    const build = await inspectWebBuild(path, item.revision, item.manifest)
    return { build, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

// Only the operator's host CLI writes this directory, separately from development builds and project data.
export const composeFeed = resolve(import.meta.dir, "../../../../../dist/efp-web-compose")

async function stage(data: Uint8Array) {
  const path = join(composeFeed, ".staging-" + randomUUID())
  const file = await open(path, "wx", 0o600)
  try {
    try {
      await file.writeFile(data)
      // Public client bytes only. The container runs as a different, non-root user.
      if (process.platform !== "win32") await file.chmod(0o644)
      await file.sync()
    } finally {
      await file.close()
    }
    return path
  } catch (error) {
    await unlink(path)
    throw error
  }
}

type Head = Awaited<ReturnType<typeof readComposePointer>>

async function switching<A extends object>(update: (prior: Head) => Promise<A>) {
  await mkdir(composeFeed, { recursive: true, mode: 0o755 })
  await checkRoot(composeFeed)
  const lock = join(composeFeed, ".switch")
  await mkdir(lock, { mode: 0o700 })
  let retainedLock = false
  let result: A
  try {
    result = await update(await readComposePointer(composeFeed))
  } finally {
    await rmdir(lock).catch(() => { retainedLock = true })
  }
  return { ...result, ...(retainedLock ? { retainedLock: true as const } : {}) }
}

async function switchTo(current: Archive | null, previous?: Archive | null, confirm?: () => Promise<boolean>) {
  const data = { kind: "efp-web-compose", protocol: 1, current, previous }
  const temp = await stage(Buffer.from(JSON.stringify(data)))
  try {
    if (confirm && !await confirm()) throw new WebSourceChanged()
    await rename(temp, pointer(composeFeed))
  } catch (error) {
    await unlink(temp)
    throw error
  }
  const expected = current ? current.revision + " " + current.manifest : "bundled"
  return {
    revision: current?.revision ?? "bundled",
    previous: previous === null ? "bundled" : previous?.revision,
    checkCommand: "docker compose exec -T web efp-web-status " + expected,
  }
}

/** Called only after checking both GitHub artifacts. No tokens or reports enter the read-only mount. */
export async function stageComposeClient(input: Archive, bytes: Uint8Array, confirm: () => Promise<boolean>) {
  const next = decodeArchive(input)
  if (bytes.length !== next.bytes || hash(bytes) !== next.sha256) throw new Error("Mismatched Web archive")
  return switching(async prior => {
    const active = prior?.current ?? null
    if (active) await verified(composeFeed, active)
    for (const known of [active, prior?.previous]) {
      if (known?.revision === next.revision && known.manifest !== next.manifest)
        throw new Error("Web revision is immutable")
    }
    const previous = active?.revision === next.revision ? prior?.previous : active
    const target = archive(composeFeed, next)
    const existing = await stat(target)
    if (existing) await verified(composeFeed, next)
    else {
      const staged = await stage(bytes)
      try {
        await rename(staged, target)
      } catch (error) {
        await unlink(staged)
        throw error
      }
    }
    const result = await switchTo(next, previous, confirm).catch(async error => {
      if (!existing) await unlink(target)
      throw error
    })
    let retainedArchive = false
    for (const old of [active, prior?.previous]) {
      if (!old || old.sha256 === next.sha256 || old.sha256 === previous?.sha256) continue
      await verified(composeFeed, old).then(() => unlink(archive(composeFeed, old)))
        .catch(() => { retainedArchive = true })
    }
    return { ...result, ...(retainedArchive ? { retainedArchive: true as const } : {}) }
  })
}

/** First rollback reselects the immutable bundled client. Subsequent switches verify the old ZIP offline. */
export function rollbackComposeClient() {
  return switching(async prior => {
    if (!prior || prior.previous === undefined) throw new Error("No earlier Compose Web client")
    if (prior.previous) await (await loadComposeBuild(composeFeed, prior.previous)).dispose()
    const active = prior.current
    const previous = active ? await verified(composeFeed, active).then(() => active, () => undefined) : null
    return switchTo(prior.previous, previous)
  })
}
