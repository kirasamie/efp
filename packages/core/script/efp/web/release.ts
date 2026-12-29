import { Schema } from "effect"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises"
import { join, relative, resolve, sep } from "node:path"

const Revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
const parseRevision = Schema.decodeUnknownSync(Revision)
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const decodePointer = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      revision: Revision,
      protocol: Schema.Literal(1),
      manifest: Digest,
      previous: Schema.optionalKey(Schema.Struct({ revision: Revision, manifest: Digest })),
    }),
  ),
)
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      revision: Revision,
      protocol: Schema.Literal(1),
      files: Schema.Record(Schema.String, Digest),
    }),
  ),
)
const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")

/** Trusted local deployment directory. No browser request chooses the root or the active build. */
export const webChannel = resolve(import.meta.dir, "../../../../../dist/efp-web")
const pointer = join(webChannel, "current.json")
const lock = join(webChannel, ".switch")

/** Validate the full build ID before constructing any path from operator or client input. */
export const releasePath = (revision: string) => join(webChannel, "releases", parseRevision(revision))

async function inventory(root: string) {
  const files: Record<string, string> = Object.create(null)
  const scan = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name)
      const name = relative(root, file).split(sep).join("/")
      if (entry.isDirectory()) {
        await scan(file)
        continue
      }
      if (!entry.isFile() || entry.isSymbolicLink() || name.includes("\\") || name.endsWith(".map"))
        throw new Error("Unexpected file in Web deployment")
      if (name !== "release.json") files[name] = digest(await readFile(file))
    }
  }
  await scan(root)
  return files
}

function assertEntry(html: string, revision: string, files: Readonly<Record<string, string>>) {
  const entry = html.match(/<script\b[^>]*\bsrc="\/([^"]+\.js)"/)?.[1]
  if (!entry?.startsWith("_assets/" + revision + "/") || !Object.hasOwn(files, entry))
    throw new Error("Missing versioned Web entry point")
}

/** Seal a newly built directory before moving it into the immutable release set. */
export async function stageRelease(stage: string, revision: string) {
  const target = releasePath(revision)
  const files = await inventory(stage)
  assertEntry(await readFile(join(stage, "index.html"), "utf8"), revision, files)
  await writeFile(join(stage, "release.json"), JSON.stringify({ revision, protocol: 1, files }), { flag: "wx" })
  await mkdir(join(webChannel, "releases"), { recursive: true })
  await rename(stage, target)
}

async function readRelease(revision: string, expected?: string) {
  const path = releasePath(revision)
  if (
    (await lstat(path)).isSymbolicLink() ||
    relative(await realpath(webChannel), await realpath(path)) !== join("releases", revision)
  )
    throw new Error("Web release outside channel")
  return inspectWebBuild(path, revision, expected)
}

/** Match the manifest, entry point and every asset before accepting an extracted archive. */
export async function inspectWebBuild(path: string, revision: string, expected?: string) {
  const file = join(path, "release.json")
  const stat = await lstat(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4_194_304) throw new Error("Invalid Web manifest")
  const data = await readFile(file, "utf8")
  const manifest = digest(data)
  if (expected && manifest !== expected) throw new Error("Unexpected Web manifest")
  const release = decodeManifest(data)
  if (release.revision !== revision) throw new Error("Unexpected Web revision")
  const actual = await inventory(path)
  if (
    Object.keys(actual).length !== Object.keys(release.files).length ||
    Object.entries(actual).some(([name, hash]) => hash !== release.files[name])
  )
    throw new Error("Incomplete or corrupt Web release")
  const html = await readFile(join(path, "index.html"), "utf8")
  assertEntry(html, revision, actual)
  const scripts = Array.from(
    html.matchAll(/<script\b[^>]*>([\s\S]+?)<\/script>/gi),
    ([, body]) => "'sha256-" + createHash("sha256").update(body).digest("base64") + "'",
  )
  return { path, html, scripts, files: actual, revision, protocol: release.protocol, manifest }
}

/** A missing pointer is a first install. A malformed pointer must not erase the last rollback target. */
async function priorRelease() {
  const stat = await lstat(pointer).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!stat) return
  if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid Web pointer")
  return decodePointer(await readFile(pointer, "utf8"))
}

type Pointer = Awaited<ReturnType<typeof priorRelease>>

/** Serialize manual and remote switches so a racing publisher cannot overwrite the rollback pointer. */
async function switching<T extends object>(fn: (prior: Pointer) => Promise<T>) {
  // mkdir acquires the lock in one step. No partially written lock file can survive a full disk.
  await mkdir(lock, { mode: 0o700 })
  let retainedLock = false
  let result: T
  try {
    result = await fn(await priorRelease())
  } finally {
    await rmdir(lock).catch(() => { retainedLock = true })
  }
  return { ...result, ...(retainedLock ? { retainedLock: true as const } : {}) }
}

/** Health checks can take seconds. Reconfirm the source under the lock after all expensive local work. */
async function replacePointer(prior: Pointer, revision: string, expected?: string, current?: () => Promise<boolean>) {
  const { protocol, manifest } = await readRelease(revision, expected)
  if (prior?.revision === revision && prior.manifest !== manifest)
    throw new Error("Web revision is immutable")
  const previous = prior?.revision === revision ? prior.previous :
    prior && { revision: prior.revision, manifest: prior.manifest }
  const temp = join(webChannel, ".activate-" + randomUUID())
  const file = await open(temp, "wx", 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify({ revision, protocol, manifest, previous }))
      await file.sync()
    } finally {
      await file.close()
    }
    if (current && !await current()) throw new WebSourceChanged()
    await rename(temp, pointer)
  } catch (error) {
    await unlink(temp)
    throw error
  }
  return { revision, previous: previous?.revision }
}

/** Atomically activate a complete build from the operator's local release set. */
export async function activateRelease(revision: string) {
  return switching(async prior => {
    if (prior && prior.revision !== revision) await readRelease(prior.revision, prior.manifest)
    return replacePointer(prior, revision)
  })
}

/** Switch only to the last activated build, with its previously recorded digest. Works offline. */
export async function rollbackRelease() {
  return switching(async prior => {
    if (!prior?.previous || prior.previous.revision === prior.revision) throw new Error("No earlier Web build")
    const healthy = await readRelease(prior.revision, prior.manifest).then(() => prior, () => undefined)
    return replacePointer(healthy, prior.previous.revision, prior.previous.manifest)
  })
}

/** A release changed or disappeared between preview and the atomic switch. */
export class WebSourceChanged extends Error {}

/** Keep a validated previous release and never overwrite a local build with different contents. */
export async function installWebBuild(stage: string, revision: string, manifest: string, current: () => Promise<boolean>) {
  return switching(async prior => {
    if (prior) await readRelease(prior.revision, prior.manifest)
    const root = join(webChannel, "releases")
    await mkdir(root, { recursive: true })
    if (relative(await realpath(webChannel), await realpath(root)) !== "releases")
      throw new Error("Invalid release root")
    const target = releasePath(revision)
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!existing) await rename(stage, target)
    return replacePointer(prior, revision, manifest, current)
  })
}

type Build = Awaited<ReturnType<typeof readRelease>>

/** Serve only sealed files and keep old lazy chunks available for tabs with unsaved edits. */
export async function openWebChannel() {
  const readPointer = async () => decodePointer(await readFile(pointer, "utf8"))
  const first = await readPointer()
  let active = await readRelease(first.revision, first.manifest)
  const cache = new Map<string, Build>([[active.revision, active]])
  if (first.previous && first.previous.revision !== first.revision) {
    const previous = await readRelease(first.previous.revision, first.previous.manifest).catch(() => undefined)
    if (previous) cache.set(previous.revision, previous)
  }
  let changing: Promise<Build> | undefined
  async function refresh() {
    try {
      const next = await readPointer()
      if (next.revision === active.revision && active.manifest === next.manifest) return active
      const candidate = await readRelease(next.revision, next.manifest)
      const current = await readPointer()
      if (current.manifest === candidate.manifest && current.revision === candidate.revision) {
        active = candidate
        cache.set(active.revision, active)
      }
    } catch {
      // A broken external rollout must not interrupt the last working tab.
    }
    return active
  }
  function current() {
    return (changing ??= refresh().finally(() => {
      changing = undefined
    }))
  }

  return {
    current,
    async serve(request: Request, pathname: string) {
      const name = decodeURIComponent(pathname.slice(1))
      const id = name.match(/^_assets\/([a-f0-9]{40})\//)?.[1]
      const build = id ? cache.get(id) : await current()
      if (!build) return new Response(null, { status: 404 })
      return serveWebBuild(build, request, name, id)
    },
  }
}

/** Apply exactly the same asset integrity and document policy to baked and mounted client versions. */
export async function serveWebBuild(build: Build, request: Request, name: string, id?: string) {
  const html =
    (name === "" || name === "index.html" || request.headers.get("accept")?.includes("text/html")) &&
    !id &&
    (name === "index.html" || !Object.hasOwn(build.files, name))
  if (html) {
    return new Response(build.html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": [
          "default-src 'self'",
          "base-uri 'none'",
          "form-action 'self'",
          "frame-ancestors 'none'",
          "object-src 'none'",
          "connect-src 'self' blob: data:",
          "style-src 'self' 'unsafe-inline'",
          "worker-src 'self' blob:",
          "img-src 'self' blob: data:",
          "media-src 'self' blob: data:",
          "font-src 'self' data:",
          "script-src 'self' 'wasm-unsafe-eval' " + build.scripts.join(" "),
        ].join("; "),
      },
    })
  }
  if (!Object.hasOwn(build.files, name) || (name.startsWith("_") && !id)) return new Response(null, { status: 404 })
  const file = join(build.path, name)
  if (
    relative(build.path, await realpath(file))
      .split(sep)
      .join("/") !== name
  )
    return new Response(null, { status: 404 })
  const bytes = await readFile(file)
  if (digest(bytes) !== build.files[name]) return new Response(null, { status: 503 })
  return new Response(bytes, {
    headers: {
      "content-type": Bun.file(file).type || "application/octet-stream",
      "cache-control": id ? "public, max-age=31536000, immutable" : "no-cache",
    },
  })
}
