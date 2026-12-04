import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ProviderCatalogSnapshot } from "@opencode/schema/efp-desktop-provider"
import { readCatalogSnapshot, replaceCatalogSnapshot } from "./catalog-store"

test("SQLite retains the catalog across opens and rejects new writes for replaced revisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "efp-provider-catalog-"))
  const file = join(dir, "profile.sqlite")
  let db = new DatabaseSync(file)
  const snapshot = {
    revision: "first", models: [{ id: "vendor/one" }], refreshedAt: 100, attemptedAt: 100, nextAttemptAt: 200,
    lastFailure: null, addedIds: [], unavailableIds: [],
  } satisfies ProviderCatalogSnapshot

  try {
    db.exec(`CREATE TABLE provider_profile (id INTEGER PRIMARY KEY, profile TEXT NOT NULL)`)
    db.prepare("INSERT INTO provider_profile (id, profile) VALUES (1, ?)").run(JSON.stringify({ revision: "first" }))
    expect(readCatalogSnapshot(db, "first")).toBeNull()
    replaceCatalogSnapshot(db, snapshot)
    db.close()

    db = new DatabaseSync(file)
    expect(readCatalogSnapshot(db, "first")).toEqual(snapshot)
    db.prepare("UPDATE provider_profile SET profile = ? WHERE id = 1").run(JSON.stringify({ revision: "second" }))
    expect(readCatalogSnapshot(db, "first")).toBeNull()
    const updated = { ...snapshot, revision: "second", models: [{ id: "vendor/two" }] }
    replaceCatalogSnapshot(db, updated)
    replaceCatalogSnapshot(db, snapshot)
    expect(readCatalogSnapshot(db, "second")).toEqual(updated)
    db.prepare("UPDATE provider_catalog SET snapshot = ? WHERE id = 1").run("corrupt cache")
    expect(readCatalogSnapshot(db, "second")).toBeNull()
    replaceCatalogSnapshot(db, updated)
    expect(readCatalogSnapshot(db, "second")).toEqual(updated)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
