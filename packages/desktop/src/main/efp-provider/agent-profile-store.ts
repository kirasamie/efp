import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { agentProfileKey, ProviderAgentCheck, validAgentProfileName, type ProviderFailure } from "@opencode/schema/efp-desktop-provider"
import { Effect, Schema } from "effect"

type Database = <A>(use: (db: DatabaseSync) => A) => A | null
type Vault = {
  readonly seal: (text: string) => Promise<Uint8Array>
  readonly open: (bytes: Uint8Array) => Promise<string>
}


const alias = Schema.String.check(Schema.isBetweenLength(1, 256), Schema.isPattern(/^efp[1-4]-[a-f0-9]{24}:[!-~]+$/))
const Saved = Schema.Struct({
  ...ProviderAgentCheck.fields,
  name: Schema.String.check(Schema.isBetweenLength(1, 48)),
  decision: alias,
  worker: Schema.optionalKey(alias),
  review: Schema.optionalKey(alias),
})
const kind = "efp-agent-profiles-v1"
const Envelope = Schema.Struct({
  kind: Schema.Literal(kind),
  version: Schema.String.check(Schema.isUUID()),
  items: Schema.Array(Saved).check(Schema.isMaxLength(8)),
})
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Envelope), { onExcessProperty: "error" })
export type SavedAgentProfile = typeof Saved.Type
export type Library = Pick<typeof Envelope.Type, "version" | "items">
export type AgentProfileStore = ReturnType<typeof agentProfileStore>
const unavailable = (): ProviderFailure => "storage-unavailable"

/** One sealed document. Its cleartext version is only a compare-and-swap key and must agree with the sealed version. */
export function agentProfileStore(database: Database, vault: Vault) {
  const read = Effect.tryPromise({
    try: async (): Promise<Library> => {
      const row = database(db => {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'efp_agent_profiles' AND type = 'table'").get()) return
        return db.prepare("SELECT version, encrypted FROM efp_agent_profiles WHERE id = 1").get()
      })
      if (row === null) throw new Error("Missing profile database")
      if (!row) return { version: "", items: [] }
      if (!(row.encrypted instanceof Uint8Array) || row.encrypted.byteLength > 65_536) throw new Error("Invalid profiles")
      const data = decode(await vault.open(row.encrypted))
      if (data.version !== row.version || data.items.some(item => !validAgentProfileName(item.name)) ||
        new Set(data.items.map(item => agentProfileKey(item.name))).size !== data.items.length) throw new Error("Invalid profiles")
      return data
    },
    catch: unavailable,
  })

  const write = (current: string, items: Library["items"]) => Effect.tryPromise({
    try: async () => {
      const version = randomUUID()
      const text = JSON.stringify({ kind, version, items })
      if (Buffer.byteLength(text) > 32_768) throw new Error("Profiles too large")
      decode(text)
      const encrypted = await vault.seal(text)
      if (encrypted.byteLength > 65_536) throw new Error("Profiles too large")
      const written = database(db => {
        db.exec("CREATE TABLE IF NOT EXISTS efp_agent_profiles (id INTEGER PRIMARY KEY CHECK(id = 1), version TEXT NOT NULL, encrypted BLOB NOT NULL)")
        const result = current
          ? db.prepare("UPDATE efp_agent_profiles SET version = ?, encrypted = ? WHERE id = 1 AND version = ?")
            .run(version, encrypted, current)
          : db.prepare("INSERT INTO efp_agent_profiles (id, version, encrypted) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING")
            .run(version, encrypted)
        return result.changes === 1
      })
      if (written === null) throw new Error("Missing profile database")
      return written ? { version, items } : undefined
    },
    catch: unavailable,
  })
  return { read, write }
}
