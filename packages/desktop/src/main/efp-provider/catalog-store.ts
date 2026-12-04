import type { DatabaseSync } from "node:sqlite"
import { ProviderCatalogSnapshot } from "@opencode/schema/efp-desktop-provider"
import { Option, Schema } from "effect"

const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(ProviderCatalogSnapshot))

/** Reads the current revision's snapshot, tolerating older databases and invalid cached data. */
export function readCatalogSnapshot(db: DatabaseSync, revision: string) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'provider_catalog' AND type = 'table'").get()
  if (!table) return null
  const row = db.prepare(`
    SELECT catalog.snapshot FROM provider_catalog AS catalog JOIN provider_profile AS provider USING (id)
    WHERE json_extract(provider.profile, '$.revision') = ? AND catalog.revision = ?
  `).get(revision, revision)
  const snapshot = row ? Option.getOrNull(decodeSnapshot(row.snapshot)) : null
  return snapshot?.revision === revision ? snapshot : null
}

/** Atomically replaces the catalog only if the stored provider revision still owns it. */
export function replaceCatalogSnapshot(db: DatabaseSync, snapshot: ProviderCatalogSnapshot) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_catalog (
      id INTEGER PRIMARY KEY CHECK (id = 1), revision TEXT NOT NULL, snapshot TEXT NOT NULL
    )
  `)
  db.prepare(`
    INSERT INTO provider_catalog (id, revision, snapshot)
    SELECT id, ?, ? FROM provider_profile WHERE id = 1 AND json_extract(profile, '$.revision') = ?
    ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, snapshot = excluded.snapshot
  `).run(snapshot.revision, JSON.stringify(snapshot), snapshot.revision)
}
