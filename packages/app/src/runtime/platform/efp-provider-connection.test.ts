import { expect, test } from "bun:test"
import type { ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { desktopChatDefault, shouldActivateProviderConnection, transitionProviderConnection } from "./efp-provider-connection"

const profile = {
  kind: "custom",
  baseUrl: "https://example.test/api",
  name: "Example",
  revision: "fixture",
  hasKey: true,
  modelId: null,
} satisfies ProviderProfile

test("a fresh local chat picks the activated EFP profile before unrelated free models", () => {
  const active = { ...profile, modelId: "manual", autoModels: { low: "l", standard: "s", high: "h" } }
  const local = (modelID: string) => ({ providerID: "efp-desktop", modelID })
  expect(desktopChatDefault(active)).toEqual(local("efp-auto:standard"))
  expect(desktopChatDefault({ ...active, autoModels: { low: "l", high: "h" } })).toEqual(local("efp-auto:low"))
  expect(desktopChatDefault({ ...active, autoModels: { high: "h" } })).toEqual(local("efp-auto:high"))
  expect(desktopChatDefault({ ...active, autoModels: {} })).toEqual(local("manual"))
  expect(desktopChatDefault({ ...active, hasKey: false })).toBeUndefined()
  expect(desktopChatDefault(null)).toBeUndefined()
})

test("first launch waits for a key and a selectable model", () => {
  expect(transitionProviderConnection("checking", { type: "read", profile: null })).toBe("required")
  const pending = transitionProviderConnection("required", { type: "activating" })
  expect(transitionProviderConnection(pending, { type: "applied", profile })).toBe("model-required")
  expect(transitionProviderConnection("model-required", {
    type: "applied", profile: { ...profile, autoModels: { standard: "fixture/model" } },
  })).toBe("available")
})

test("an earlier read cannot unlock the chat while activating or after a failure", () => {
  const configured = { ...profile, modelId: "fixture/model" }
  const pending = transitionProviderConnection("available", { type: "activating" })
  expect(transitionProviderConnection(pending, { type: "read", profile: configured })).toBe("activating")
  const failed = transitionProviderConnection(pending, { type: "failed" })
  expect(transitionProviderConnection(failed, { type: "read", profile: configured })).toBe("failed")
  expect(transitionProviderConnection(failed, { type: "applied", profile: configured })).toBe("available")
})

test("an unchanged refresh retries failure but leaves an active service alone", () => {
  const configured = { ...profile, autoModels: { standard: "fixture/model" } }
  expect(shouldActivateProviderConnection(configured, configured, false)).toBe(false)
  expect(shouldActivateProviderConnection(configured, configured, true)).toBe(true)
  expect(shouldActivateProviderConnection(configured, { ...profile, revision: "next" }, false)).toBe(true)
  expect(shouldActivateProviderConnection(null, profile, false)).toBe(false)
})

test("manual loopback without credentials can send, while a remote API still needs its key", () => {
  const local = { ...profile, baseUrl: "http://localhost:1234/v1", hasKey: false }
  expect(transitionProviderConnection("checking", { type: "read", profile: local })).toBe("model-required")
  const configured = { ...local, modelId: "fixture/chat" }
  expect(transitionProviderConnection("checking", { type: "read", profile: configured })).toBe("available")
  expect(transitionProviderConnection("checking", {
    type: "read", profile: { ...configured, baseUrl: "https://example.test/v1" },
  })).toBe("required")
})
