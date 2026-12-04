import type { DatabaseSync } from "node:sqlite"
import {
  ProviderCatalogSnapshotData,
  type ProviderCatalogSnapshot,
} from "@opencode/schema/efp-desktop-provider"
import { Option, Schema } from "effect"

const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(ProviderCatalogSnapshotData))
const decodeSequence = Schema.decodeUnknownOption(Schema.Natural)

/** Reads the current revision's snapshot, tolerating older databases and invalid cached data. */
export function readCatalogSnapshot(db: DatabaseSync, revision: string): ProviderCatalogSnapshot | null {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'provider_catalog' AND type = 'table'").get()
  if (!table) return null
  const row = db.prepare(`
    SELECT catalog.* FROM provider_catalog AS catalog JOIN provider_profile AS provider USING (id)
    WHERE json_extract(provider.profile, '$.revision') = ? AND catalog.revision = ?
  `).get(revision, revision)
  if (!row) return null
  const snapshot = Option.getOrNull(decodeSnapshot(row.snapshot))
  const sequence = Option.getOrNull(decodeSequence(row.sequence ?? 0))
  if (snapshot?.revision !== revision || sequence === null) return null
  const successfulSequence = Option.getOrNull(decodeSequence(row.successful_sequence))
  return {
    ...snapshot,
    sequence,
    successfulSequence: successfulSequence ?? (snapshot.refreshedAt === null ? null : 0),
  }
}

/** Atomically replaces and sequences the catalog only for the current provider revision. */
export function replaceCatalogSnapshot(db: DatabaseSync, snapshot: ProviderCatalogSnapshotData) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_catalog (
      id INTEGER PRIMARY KEY CHECK (id = 1), revision TEXT NOT NULL, snapshot TEXT NOT NULL,
      sequence INTEGER NOT NULL DEFAULT 0, successful_sequence INTEGER
    )
  `)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('provider_catalog') WHERE name = 'sequence'").get()) {
    db.exec("ALTER TABLE provider_catalog ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0")
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('provider_catalog') WHERE name = 'successful_sequence'").get()) {
    db.exec("ALTER TABLE provider_catalog ADD COLUMN successful_sequence INTEGER")
  }
  db.prepare(`
    INSERT INTO provider_catalog (id, revision, snapshot, sequence, successful_sequence)
    SELECT id, ?, ?, 1, ? FROM provider_profile WHERE id = 1 AND json_extract(profile, '$.revision') = ?
    ON CONFLICT(id) DO UPDATE SET
      revision = excluded.revision, snapshot = excluded.snapshot, sequence = provider_catalog.sequence + 1,
      successful_sequence = CASE
        WHEN excluded.successful_sequence IS NOT NULL THEN provider_catalog.sequence + 1
        WHEN provider_catalog.revision = excluded.revision THEN provider_catalog.successful_sequence
        ELSE NULL
      END
  `).run(snapshot.revision, JSON.stringify(snapshot), snapshot.lastFailure === null ? 1 : null, snapshot.revision)
}
