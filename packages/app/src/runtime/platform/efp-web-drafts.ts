import { Effect, Predicate } from "effect"
import { initializeDraftDatabase, referenced } from "@/runtime/persistence/drafts"
import type { WebSession } from "./efp-web-client"

/** Only the previous browser stored unsent drafts under a hash of the project path alone. */
export interface DraftOffer {
  readonly source: string
  readonly target: string
  readonly ownerKey: string
  readonly profile: string
}

/** Do not create a missing source or upgrade an unfamiliar version. */
function existing(name: string) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => request.transaction?.abort()
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
}

/** Count entries without reading any document or attachment values. */
async function populated(name: string, stores: string[]) {
  const db = await existing(name)
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(stores)
      const counts = stores.map((store) => tx.objectStore(store).count())
      tx.oncomplete = () => resolve(counts.some((read) => read.result > 0))
      tx.onabort = () => reject(new Error("Cannot inspect Web drafts"))
    })
  } finally {
    db.close()
  }
}

/** Only look at database names and counts until the user chooses the destination. */
async function draftOffer(session: WebSession): Promise<DraftOffer | undefined> {
  if (session.history?.storage !== "profile") return
  if (!globalThis.crypto?.subtle || !navigator.locks || !indexedDB.databases) throw new Error("Cannot inspect Web drafts")
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session.directory))
  const previous = Array.from(new Uint8Array(hash, 0, 16), (n) => n.toString(16).padStart(2, "0")).join("")
  if (previous === session.scope) return
  const source = "efp-web-" + previous
  const target = "efp-web-" + session.scope
  const ownerKey = "efp.web.import.v1." + previous
  const profile = session.history.id
  const databases = await indexedDB.databases()
  if (!databases.some((db) => db.name === source && db.version === 1)) return
  const owner = localStorage.getItem(ownerKey)
  if ((owner !== null && owner !== profile) || localStorage.getItem(ownerKey + "." + profile)) return
  if (databases.some((db) => db.name === target) && await populated(target, ["documents", "blobs"])) return
  if (await populated(source, ["documents"])) return { source, target, ownerKey, profile }
}

/** Never re-offer a completed copy or a declined source in the same profile. */
export function dismissDraftOffer(offer: DraftOffer) {
  try {
    localStorage.setItem(offer.ownerKey + "." + offer.profile, "closed")
  } catch {
    // A browser that disables preferences can offer the choice again. No draft is modified.
  }
}

interface DraftSnapshot {
  documents: Map<string, string>
  blobs: Map<string, Blob>
}

/** Take a single read-only snapshot and refuse oversized, damaged or incomplete drafts before any copy. */
function snapshot(db: IDBDatabase) {
  return new Promise<DraftSnapshot>((resolve, reject) => {
    const tx = db.transaction(["documents", "blobs"], "readonly")
    const documents = new Map<string, string>()
    const blobs = new Map<string, Blob>()
    const needed = new Set<string>()
    let bytes = 0
    tx.onabort = () => reject(new Error("Cannot read Web drafts"))
    tx.oncomplete = () => {
      if (!documents.size || blobs.size !== needed.size) return reject(new Error("Incomplete Web drafts"))
      resolve({ documents, blobs })
    }
    const rows = tx.objectStore("documents").openCursor()
    rows.onsuccess = () => {
      const row = rows.result
      if (!row) return
      const value: unknown = row.value
      if (!Predicate.isString(row.key) || !Predicate.isString(value) || documents.size >= 1024) return tx.abort()
      bytes += 2 * (value.length + row.key.length)
      if (bytes > 128 * 1024 * 1024) return tx.abort()
      documents.set(row.key, value)
      try {
        for (const id of referenced(value)) {
          if (needed.has(id)) continue
          if (needed.size >= 4096) return tx.abort()
          needed.add(id)
          const read = tx.objectStore("blobs").get(id)
          read.onsuccess = () => {
            const blob: unknown = read.result
            if (!(blob instanceof Blob)) return tx.abort()
            bytes += blob.size
            if (bytes > 128 * 1024 * 1024) return tx.abort()
            blobs.set(id, blob)
          }
        }
        row.continue()
      } catch {
        tx.abort()
      }
    }
  })
}

/** Create the target if necessary. Check both stores and insert the complete snapshot in one transaction. */
function createCopy(offer: DraftOffer, drafts: DraftSnapshot, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const request = indexedDB.open(offer.target, 1)
    request.onupgradeneeded = (event) => {
      if (event.oldVersion !== 0 || signal.aborted) return request.transaction?.abort()
      initializeDraftDatabase(request.result)
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      try {
        signal.throwIfAborted()
        const tx = db.transaction(["documents", "blobs"], "readwrite")
        const abort = () => {
          try { tx.abort() } catch { /* The browser may already have committed this atomic transaction. */ }
        }
        signal.addEventListener("abort", abort, { once: true })
        tx.oncomplete = () => {
          signal.removeEventListener("abort", abort)
          resolve()
        }
        tx.onabort = () => {
          signal.removeEventListener("abort", abort)
          reject(new Error("Cannot replace existing Web drafts"))
        }
        const documents = tx.objectStore("documents")
        const blobs = tx.objectStore("blobs")
        const documentCount = documents.count()
        const blobCount = blobs.count()
        // IndexedDB executes requests in transaction order. Another tab cannot write between this check and the adds.
        blobCount.onsuccess = () => {
          try {
            if (documentCount.result || blobCount.result || signal.aborted ||
                localStorage.getItem(offer.ownerKey + "." + offer.profile)) return tx.abort()
            localStorage.setItem(offer.ownerKey, offer.profile)
            for (const [id, blob] of drafts.blobs) blobs.add(blob, id)
            for (const [key, draft] of drafts.documents) documents.add(draft, key)
          } catch {
            tx.abort()
          }
        }
      } catch (error) {
        reject(error)
      } finally {
        db.close()
      }
    }
  })
}

/** Reserve one profile across tabs before copying locally. Interrupted imports can retry only for that profile. */
async function importDrafts(offer: DraftOffer, signal: AbortSignal) {
  return navigator.locks.request(offer.ownerKey, { mode: "exclusive", ifAvailable: true }, async (lock) => {
    const owner = localStorage.getItem(offer.ownerKey)
    if (!lock || (owner !== null && owner !== offer.profile) || localStorage.getItem(offer.ownerKey + "." + offer.profile))
      throw new Error("Web drafts already claimed")
    signal.throwIfAborted()
    const db = await existing(offer.source)
    try {
      const drafts = await snapshot(db)
      signal.throwIfAborted()
      await createCopy(offer, drafts, signal)
      dismissDraftOffer(offer)
    } finally {
      db.close()
    }
  })
}

/** Keep an unavailable browser distinct from a confirmed absence of older drafts. */
export const inspectBrowserDrafts = (session: WebSession) =>
  Effect.tryPromise(() => draftOffer(session)).pipe(Effect.timeout("4 seconds"), Effect.orElseSucceed(() => "unavailable" as const))

/** Cancel a pending creation on timeout or disposal. The original database is always read-only. */
export const copyBrowserDrafts = (offer: DraftOffer) =>
  Effect.tryPromise((signal) => importDrafts(offer, signal)).pipe(Effect.timeout("25 seconds"), Effect.result)
