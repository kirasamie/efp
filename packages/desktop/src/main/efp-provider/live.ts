import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { ProviderProfile, type ProviderFailure } from "@opencode/schema/efp-desktop-provider"
import { app, safeStorage } from "electron"
import { Effect, Layer, Redacted, Schema } from "effect"

import { DesktopProvider, type ProviderRecord } from "./service"
import { readDesktopAutoPolicy } from "./model-policy"
import { readCatalogSnapshot, replaceCatalogSnapshot } from "./catalog-store"

/** Decodes the one stored profile without including the ciphertext in diagnostics. */
const ProfileJson = Schema.fromJsonString(ProviderProfile)
const decodeProfile = Schema.decodeUnknownSync(ProfileJson)

/** Keeps SQLite open only for the synchronous statement that needs it. */
function withDatabase<A>(use: (db: DatabaseSync) => A, readOnly = false) {
  const file = path.join(app.getPath("userData"), "efp-provider.sqlite")
  if (readOnly && !existsSync(file)) return null
  const db = new DatabaseSync(file, { readOnly })
  try {
    return use(db)
  } finally {
    db.close()
  }
}

/** Loads public metadata and ciphertext from SQLite without opening the OS vault. */
function read() {
  return Effect.try({
    try: () =>
      withDatabase((db): ProviderRecord | null => {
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
function write(record: ProviderRecord) {
  return Effect.try({
    try: () => {
      withDatabase((db) => {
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

/** Reads the singleton snapshot for the current profile, including pre-snapshot database versions. */
const catalogStore: NonNullable<DesktopProvider.Dependencies["Service"]["catalogStore"]> = {
  read: (revision) => Effect.try({
    try: () => withDatabase((db) => readCatalogSnapshot(db, revision), true),
    catch: (): ProviderFailure => "storage-unavailable",
  }),
  replace: (snapshot) => Effect.try({
    try: () => {
      withDatabase((db) => replaceCatalogSnapshot(db, snapshot))
    },
    catch: (): ProviderFailure => "storage-unavailable",
  }),
}

/** Requires a supported Windows vault; never substitutes plaintext storage. */
async function requireVault() {
  if (process.platform !== "win32" || !(await safeStorage.isAsyncEncryptionAvailable()))
    throw new Error("Windows credential storage is unavailable")
}

const policies = readDesktopAutoPolicy(process.env.EFP_DESKTOP_AUTO_POLICY)

const dependencies = Layer.succeed(
  DesktopProvider.Dependencies,
  DesktopProvider.Dependencies.of({
    read,
    write,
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
    autoPolicy: (baseUrl) => policies.get(baseUrl),
    catalogStore,
  }),
)

/** Provides live Windows vault storage and HTTPS requests to the Desktop RPC layer. */
export const DesktopProviderLive = DesktopProvider.layer.pipe(Layer.provide(dependencies))
