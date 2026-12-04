import { expect, test } from "bun:test"
import type { ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { Effect } from "effect"
import { activateProvider } from "./activate"

const profile = {
  kind: "custom",
  name: "Fixture",
  baseUrl: "https://api.example.test",
  modelId: "fixture/model",
  revision: "new",
  hasKey: true,
} satisfies ProviderProfile

test("retries when a newer window joins a reconnect for an older revision", async () => {
  let attempts = 0
  await Effect.runPromise(activateProvider("new", Effect.succeed(profile), Effect.sync(() => ({
    managedRevision: ++attempts === 1 ? "old" : "new",
  }))))
  expect(attempts).toBe(2)
})

test("rejects a revision replaced while the sidecar was starting", async () => {
  let current = profile
  const activation = activateProvider("new", Effect.sync(() => current), Effect.sync(() => {
    current = { ...profile, revision: "later" }
    return { managedRevision: "new" }
  }))
  expect(await Effect.runPromise(Effect.flip(activation))).toBe("stale-profile")
})

test("clearing the final model waits for an unmanaged sidecar", async () => {
  let attempts = 0
  await Effect.runPromise(activateProvider("new", Effect.succeed({ ...profile, modelId: null }), Effect.sync(() =>
    ++attempts === 1 ? { managedRevision: "old" } : {},
  )))
  expect(attempts).toBe(2)
})
