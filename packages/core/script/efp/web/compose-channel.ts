import { inspectComposePointer, loadComposeBuild, readComposePointer } from "./compose-feed"
import { type openWebChannel, serveWebBuild } from "./release"

type Channel = Awaited<ReturnType<typeof openWebChannel>>
type Item = NonNullable<Awaited<ReturnType<typeof readComposePointer>>>["current"]
type Snapshot = Awaited<ReturnType<typeof loadComposeBuild>> & { readers: number; retired: boolean }

/** A host-side pointer alone cannot prove which snapshot the gateway serves. Expose identifiers only. */
export function clientIdentity(build: Awaited<ReturnType<Channel["current"]>>, generation = 0) {
  return { revision: build.revision, manifest: build.manifest, index: build.files["index.html"], generation }
}

async function discard(snapshot: Snapshot) {
  snapshot.retired = true
  if (snapshot.readers === 0)
    await snapshot.dispose().catch(() => console.warn("EFP Web could not retire a temporary client directory."))
}

/** Only an opt-in container sees this read-only channel. A failed mount never replaces its last working client. */
export async function composeWebChannel(bundled: Channel, root: string) {
  const fallback = await bundled.current()
  let active: Snapshot | undefined
  let cache = new Map<string, Snapshot>()
  let installed = ""
  let generation = 0
  let failure: { key: string; until: number } | undefined
  let loading: Promise<void> | undefined

  async function load(item: Item): Promise<Snapshot | undefined> {
    if (!item) return
    const cached = cache.get(item.revision)
    const known = item.revision === fallback.revision ? fallback : cached?.build
    if (known) {
      if (known.manifest !== item.manifest) throw new Error("Ambiguous Web build")
      return cached
    }
    const result = await loadComposeBuild(root, item)
    return { ...result, readers: 0, retired: false }
  }

  function retry(key: string) {
    failure = { key, until: Date.now() + 60_000 }
    console.warn("EFP Web could not load a client version. Retrying on a later request.")
  }

  async function refresh() {
    const pointer = await readComposePointer(root).catch(() => undefined)
    if (!pointer) return
    const key = JSON.stringify(pointer)
    if (key === installed || (failure?.key === key && Date.now() < failure.until)) return
    const next = new Map<string, Snapshot>()
    try {
      let incomplete = false
      const current = await load(pointer.current).catch(error => {
        // Keep the live snapshot on warm failure. A cold start can recover from the last good ZIP.
        if (installed || active) throw error
        incomplete = true
        return load(pointer.previous ?? null)
      })
      if (current) next.set(current.build.revision, current)
      // The host may have skipped a version between two requests. Keep the last actually served client.
      const previous = incomplete ? undefined : active && active !== current ? active :
        await load(pointer.previous ?? null).catch(() => {
          incomplete = true
          return undefined
        })
      if (previous) next.set(previous.build.revision, previous)
      if (JSON.stringify(await readComposePointer(root)) !== key) throw new Error("Web feed changed")
      const prior = cache
      if (active !== current || (!incomplete && installed !== key)) generation++
      active = current
      cache = next
      installed = incomplete ? "" : key
      if (incomplete) retry(key)
      else failure = undefined
      for (const [id, snapshot] of prior) if (!cache.has(id)) await discard(snapshot)
    } catch {
      for (const [id, snapshot] of next) if (!cache.has(id)) await discard(snapshot)
      retry(key)
    }
  }

  async function current() {
    await (loading ??= refresh().finally(() => { loading = undefined }))
    return active?.build ?? fallback
  }

  await current()
  return {
    current,
    async status() {
      const build = await current()
      const identity = clientIdentity(build, generation)
      const pointer = await inspectComposePointer(root).catch(() => null)
      if (!pointer) {
        const empty = pointer === undefined && !installed && !active && !failure && generation === identity.generation
        return { ...identity, channel: empty ? "empty" : "unavailable", selected: null }
      }
      const desired = pointer.current ?? fallback
      const matches = generation === identity.generation &&
        build === (active?.build ?? fallback) && build.revision === desired.revision &&
        build.manifest === desired.manifest && installed === JSON.stringify(pointer)
      return { ...identity, channel: matches ? "ready" : "unconfirmed", selected: pointer.current?.revision ?? "bundled" }
    },
    async serve(request: Request, pathname: string) {
      const name = decodeURIComponent(pathname.slice(1))
      const id = name.match(/^_assets\/([a-f0-9]{40})\//)?.[1]
      if (!id) await current()
      const snapshot = id ? cache.get(id) : active
      if (!snapshot) return bundled.serve(request, pathname)
      snapshot.readers++
      try {
        return await serveWebBuild(snapshot.build, request, name, id)
      } finally {
        snapshot.readers--
        if (snapshot.retired && !snapshot.readers) await discard(snapshot)
      }
    },
    async dispose() {
      await loading
      for (const snapshot of cache.values()) await discard(snapshot)
      cache.clear()
    },
  }
}
