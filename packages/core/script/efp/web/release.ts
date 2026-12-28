import { Schema } from "effect"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises"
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
  const data = await readFile(join(path, "release.json"), "utf8")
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

/** Atomically activate a complete local release. Rollback uses the same validation. */
export async function activateRelease(revision: string) {
  const { protocol, manifest } = await readRelease(revision)
  // Only a previously activated build may supply old chunks after a gateway restart.
  const prior = await readFile(pointer, "utf8").then(decodePointer).catch(() => undefined)
  const previous = prior?.revision === revision ? prior.previous :
    prior && { revision: prior.revision, manifest: prior.manifest }
  const temp = join(webChannel, ".activate-" + randomUUID())
  await writeFile(temp, JSON.stringify({ revision, protocol, manifest, previous }), { flag: "wx" })
  await rename(temp, pointer)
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
    },
  }
}
