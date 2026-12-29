import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { ProviderProfile, type ProviderFailure } from "@opencode/schema/efp-desktop-provider"
import { app, safeStorage } from "electron"
import { Effect, Layer, Redacted, Schema } from "effect"

import { DesktopProvider, type ProviderRecord } from "./service"
import { makePool, type RoutingStore } from "./pool"
import { readDesktopAutoPolicy } from "./model-policy"
import { readCatalogSnapshot, replaceCatalogSnapshot } from "./catalog-store"
import { mediaHost } from "./media-live"
import { veniceMediaAdapter } from "./media-venice"
import { budgetLedger } from "./budget-ledger"
import { videoRecovery } from "./video-recovery"
import { agentProfileStore } from "./agent-profile-store"

/** Decodes the one stored profile without including the ciphertext in diagnostics. */
const ProfileJson = Schema.fromJsonString(ProviderProfile)
const decodeProfile = Schema.decodeUnknownSync(ProfileJson)

/** Keeps SQLite open only for the synchronous statement that needs it. */
function withDatabase<A>(slot: number, use: (db: DatabaseSync) => A, readOnly = false) {
  const file = path.join(app.getPath("userData"), slot === 0 ? "efp-provider.sqlite" : `efp-provider-${slot + 1}.sqlite`)
  if (readOnly && !existsSync(file)) return null
  const db = new DatabaseSync(file, { readOnly })
  try {
    return use(db)
  } finally {
    db.close()
  }
}

/** Loads public metadata and ciphertext from SQLite without opening the OS vault. */
function read(slot: number) {
  return Effect.try({
    try: () =>
      withDatabase(slot, (db): ProviderRecord | null => {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'provider_profile' AND type = 'table'").get()) return null
        const row = db.prepare("SELECT profile, encrypted FROM provider_profile WHERE id = 1").get()
        if (!row) return null
        if (!(row.encrypted instanceof Uint8Array) || row.encrypted.byteLength === 0)
          throw new Error("Missing encrypted profile credential")
        return { profile: decodeProfile(row.profile), encrypted: row.encrypted }
      }, true),
    catch: (): ProviderFailure => "storage-unavailable",
  })
}

/** Updates encrypted bytes and metadata atomically in one SQLite statement. */
function write(slot: number, record: ProviderRecord) {
  return Effect.try({
    try: () => {
      withDatabase(slot, (db) => {
        db.exec(
          "CREATE TABLE IF NOT EXISTS provider_profile (id INTEGER PRIMARY KEY CHECK (id = 1), profile TEXT NOT NULL, encrypted BLOB NOT NULL)",
        )
        db.prepare(
          "INSERT INTO provider_profile (id, profile, encrypted) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET profile = excluded.profile, encrypted = excluded.encrypted",
        ).run(JSON.stringify(record.profile), record.encrypted)
      })
    },
    catch: (): ProviderFailure => "storage-unavailable",
  })
}

/** Each connection keeps its own snapshot, sequence and retry history. */
const catalogStore = (slot: number): NonNullable<DesktopProvider.Dependencies["Service"]["catalogStore"]> => ({
  read: (revision) => Effect.try({
    try: () => withDatabase(slot, (db) => readCatalogSnapshot(db, revision), true),
    catch: (): ProviderFailure => "storage-unavailable",
  }),
  replace: (snapshot) => Effect.try({
    try: () => {
      withDatabase(slot, (db) => replaceCatalogSnapshot(db, snapshot))
    },
    catch: (): ProviderFailure => "storage-unavailable",
  }),
})

/** Requires a supported Windows vault; never substitutes plaintext storage. */
async function requireVault() {
  if (process.platform !== "win32" || !(await safeStorage.isAsyncEncryptionAvailable()))
    throw new Error("Windows credential storage is unavailable")
}

const policies = readDesktopAutoPolicy(process.env.EFP_DESKTOP_AUTO_POLICY)
const vault = {
  seal: async (text: string) => {
    await requireVault()
    return safeStorage.encryptStringAsync(text)
  },
  open: async (bytes: Uint8Array) => {
    await requireVault()
    return (await safeStorage.decryptStringAsync(Buffer.from(bytes))).result
  },
}
const video = videoRecovery(use => withDatabase(0, use), vault)
const mediaControls = { ...mediaHost(use => withDatabase(0, use)), video }
const media = veniceMediaAdapter(mediaControls)

/** Reuse the original provider and credential verification boundary independently per slot. */
const dependencies = (slot: number) => DesktopProvider.Dependencies.of({
    read: () => read(slot),
    write: record => write(slot, record),
    encrypt: (key) =>
      Effect.tryPromise({
        try: async () => {
          await requireVault()
          return safeStorage.encryptStringAsync(Redacted.value(key))
        },
        catch: (): ProviderFailure => "storage-unavailable",
      }),
    decrypt: (encrypted) =>
      Effect.tryPromise({
        try: async () => {
          await requireVault()
          const result = await safeStorage.decryptStringAsync(Buffer.from(encrypted))
          if (result.result.length === 0 || result.result.length > 8_192) throw new Error("Invalid stored credential")
          return Redacted.make(result.result)
        },
        catch: (): ProviderFailure => "storage-unavailable",
      }),
    fetch: (url, init) => fetch(url, init),
    media,
    autoPolicy: (baseUrl) => policies.get(baseUrl),
    catalogStore: catalogStore(slot),
  })

/** Route choices are sealed separately so a database edit cannot redirect a role. */
function routingStore(vault: DesktopProvider.Dependencies["Service"]): RoutingStore {
  return {
    read: () => Effect.try({
      try: () => withDatabase(0, db => {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'provider_routing' AND type = 'table'").get()) return null
        const row = db.prepare("SELECT encrypted FROM provider_routing WHERE id = 1").get()
        if (!(row?.encrypted instanceof Uint8Array)) throw new Error("Missing sealed routes")
        return row.encrypted
      }, true),
      catch: (): ProviderFailure => "storage-unavailable",
    }).pipe(Effect.flatMap(value => value ? vault.decrypt(value) : Effect.succeed(null))),
    write: data => vault.encrypt(data).pipe(Effect.flatMap(encrypted => Effect.try({
      try: () => withDatabase(0, db => {
        db.exec("CREATE TABLE IF NOT EXISTS provider_routing (id INTEGER PRIMARY KEY CHECK(id=1), encrypted BLOB NOT NULL)")
        db.prepare("INSERT INTO provider_routing VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET encrypted=excluded.encrypted").run(encrypted)
      }),
      catch: (): ProviderFailure => "storage-unavailable",
    }))),
  }
}

/** Provides live Windows vault storage and HTTPS requests to the Desktop RPC layer. */
export const DesktopProviderLive = Layer.effect(DesktopProvider.Service, Effect.gen(function* () {
  const slots = yield* Effect.forEach([0, 1, 2, 3], slot =>
    DesktopProvider.make.pipe(Effect.provideService(DesktopProvider.Dependencies, dependencies(slot))))
  return yield* makePool(slots, routingStore(dependencies(0)), {
    ledger: budgetLedger(use => withDatabase(0, use)),
    profiles: agentProfileStore(use => withDatabase(0, use), vault),
    confirm: mediaControls.confirm,
    video,
  })
}))
