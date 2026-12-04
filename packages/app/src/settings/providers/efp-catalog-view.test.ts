import { expect, test } from "bun:test"
import type { ProviderCatalogSnapshot } from "@opencode/schema/efp-desktop-provider"
import { selectProviderCatalogModels } from "./efp-catalog-view"

const snapshot = {
  revision: "saved",
  models: [{ id: "fixture/last-success" }],
  refreshedAt: 30,
  attemptedAt: 50,
  nextAttemptAt: 60,
  lastFailure: "timeout",
  addedIds: [],
  unavailableIds: [],
} satisfies ProviderCatalogSnapshot

test("a failed refresh retains suggestions only for the saved connection", () => {
  expect(selectProviderCatalogModels("saved", undefined, snapshot)).toEqual(snapshot.models)
  expect(selectProviderCatalogModels("new", undefined, snapshot)).toEqual([])
})

test("an older cached success cannot replace an explicit refresh", () => {
  const live = { revision: "saved", startedAt: 40, models: [{ id: "fixture/live" }] }
  expect(selectProviderCatalogModels("saved", live, snapshot)).toEqual(live.models)
  expect(selectProviderCatalogModels("saved", live, { ...snapshot, refreshedAt: 45 })).toEqual(snapshot.models)
})

test("an invalidated revision hides both suggestions and cached entries", () => {
  const live = { revision: "saved", startedAt: 40, models: [{ id: "fixture/live" }] }
  expect(selectProviderCatalogModels("saved", live, snapshot, "saved")).toEqual([])
  expect(selectProviderCatalogModels("new", { ...live, revision: "new" }, snapshot, "saved")).toEqual(live.models)
})
