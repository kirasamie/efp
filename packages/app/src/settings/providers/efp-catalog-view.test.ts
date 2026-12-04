import { expect, test } from "bun:test"
import type { ProviderCatalogSnapshot } from "@opencode/schema/efp-desktop-provider"
import { acceptProviderCatalogSnapshot, selectProviderCatalogModels } from "./efp-catalog-view"

const snapshot = {
  revision: "saved",
  sequence: 3,
  successfulSequence: 2,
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
  const live = { revision: "saved", successfulSequence: 2, models: [{ id: "fixture/live" }] }
  expect(selectProviderCatalogModels("saved", live, snapshot)).toEqual(live.models)
  expect(selectProviderCatalogModels("saved", live, { ...snapshot, sequence: 4, successfulSequence: 4 }))
    .toEqual(snapshot.models)
})

test("a later attempt can move the clock backward and still replace the displayed snapshot", () => {
  const newer = { ...snapshot, sequence: 4, successfulSequence: 4, attemptedAt: 20, refreshedAt: 20 }
  expect(acceptProviderCatalogSnapshot(snapshot, newer)).toBe(newer)
  expect(acceptProviderCatalogSnapshot(newer, snapshot)).toBe(newer)
})

test("a failure advances status without superseding explicit suggestions", () => {
  const failure = { ...snapshot, sequence: 4, attemptedAt: 20 }
  const live = { revision: "saved", successfulSequence: 2, models: [{ id: "fixture/live" }] }
  expect(acceptProviderCatalogSnapshot(snapshot, failure)).toBe(failure)
  expect(selectProviderCatalogModels("saved", live, failure)).toEqual(live.models)
})

test("a successful manual refresh remains visible when the local cache cannot sequence it", () => {
  const live = { revision: "saved", successfulSequence: null, models: [{ id: "fixture/fresh" }] }
  expect(selectProviderCatalogModels("saved", live, snapshot)).toEqual(live.models)
})

test("an invalidated revision hides both suggestions and cached entries", () => {
  const live = { revision: "saved", successfulSequence: null, models: [{ id: "fixture/live" }] }
  expect(selectProviderCatalogModels("saved", live, snapshot, "saved")).toEqual([])
  expect(selectProviderCatalogModels("new", { ...live, revision: "new" }, snapshot, "saved")).toEqual(live.models)
})
