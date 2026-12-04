import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ProviderCatalogSnapshotData } from "@opencode/schema/efp-desktop-provider"
import { readCatalogSnapshot, replaceCatalogSnapshot } from "./catalog-store"

test("SQLite retains the catalog across opens and rejects new writes for replaced revisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "efp-provider-catalog-"))
  const file = join(dir, "profile.sqlite")
  let db = new DatabaseSync(file)
  const snapshot = {
    revision: "first", models: [{ id: "vendor/one" }], refreshedAt: 100, attemptedAt: 100, nextAttemptAt: 200,
    lastFailure: null, addedIds: [], unavailableIds: [],
  } satisfies ProviderCatalogSnapshotData

  try {
    db.exec(`CREATE TABLE provider_profile (id INTEGER PRIMARY KEY, profile TEXT NOT NULL)`)
    db.prepare("INSERT INTO provider_profile (id, profile) VALUES (1, ?)").run(JSON.stringify({ revision: "first" }))
    expect(readCatalogSnapshot(db, "first")).toBeNull()
    replaceCatalogSnapshot(db, snapshot)
    db.close()

    db = new DatabaseSync(file)
    expect(readCatalogSnapshot(db, "first")).toEqual({ ...snapshot, sequence: 1, successfulSequence: 1 })
    db.prepare("UPDATE provider_profile SET profile = ? WHERE id = 1").run(JSON.stringify({ revision: "second" }))
    expect(readCatalogSnapshot(db, "first")).toBeNull()
    const updated = { ...snapshot, revision: "second", models: [{ id: "vendor/two" }] }
    replaceCatalogSnapshot(db, updated)
    replaceCatalogSnapshot(db, snapshot)
    expect(readCatalogSnapshot(db, "second")).toEqual({ ...updated, sequence: 2, successfulSequence: 2 })
    db.prepare("UPDATE provider_catalog SET snapshot = ? WHERE id = 1").run("corrupt cache")
    expect(readCatalogSnapshot(db, "second")).toBeNull()
    replaceCatalogSnapshot(db, updated)
    expect(readCatalogSnapshot(db, "second")).toEqual({ ...updated, sequence: 3, successfulSequence: 3 })
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("migrates an existing snapshot and advances sequence even when the clock goes backward", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(`
      CREATE TABLE provider_profile (id INTEGER PRIMARY KEY, profile TEXT NOT NULL);
      CREATE TABLE provider_catalog (id INTEGER PRIMARY KEY, revision TEXT NOT NULL, snapshot TEXT NOT NULL);
    `)
    const snapshot = {
      revision: "saved", models: [{ id: "fixture/model" }], refreshedAt: 90, attemptedAt: 90, nextAttemptAt: 190,
      lastFailure: null, addedIds: [], unavailableIds: [],
    } satisfies ProviderCatalogSnapshotData
    db.prepare("INSERT INTO provider_profile VALUES (1, ?)").run(JSON.stringify({ revision: snapshot.revision }))
    db.prepare("INSERT INTO provider_catalog VALUES (1, ?, ?)").run(snapshot.revision, JSON.stringify(snapshot))
    expect(readCatalogSnapshot(db, "saved")).toMatchObject({ sequence: 0, successfulSequence: 0 })
    replaceCatalogSnapshot(db, { ...snapshot, attemptedAt: 40, lastFailure: "timeout" })
    expect(readCatalogSnapshot(db, "saved")).toMatchObject({ sequence: 1, successfulSequence: 0, attemptedAt: 40 })
    replaceCatalogSnapshot(db, { ...snapshot, attemptedAt: 50, refreshedAt: 50 })
    expect(readCatalogSnapshot(db, "saved")).toMatchObject({ sequence: 2, successfulSequence: 2, refreshedAt: 50 })
  } finally {
    db.close()
  }
})
