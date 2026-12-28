import { expect, test } from "bun:test"
import type { ProviderModel } from "@opencode/schema/efp-desktop-provider"
import { normalizeBaseUrl, readDesktopAutoPolicy, resolveDesktopAutoProfile } from "./model-policy"

const nano = "fixture/low"
const mini = "fixture/standard"
const full = "fixture/high"
const policy = {
  version: "fixture-v1",
  classes: { low: [nano, "alias/low"], standard: [mini, "alias/standard"], high: [full, "alias/high"] },
}

test("deployment policy is scoped to the exact API address and excludes unsafe or ambiguous entries", () => {
  const first = "https://first.example.test/v1"
  const duplicate = "https://second.example.test/v1"
  const invalid = "http://first.example.test/v1"
  const policies = readDesktopAutoPolicy(JSON.stringify({
    version: policy.version,
    connections: {
      [first]: policy.classes,
      [duplicate]: { ...policy.classes, high: [nano] },
      [invalid]: policy.classes,
    },
  }))

  expect(policies.get(first)).toEqual(policy)
  expect(policies.has(`${first}/proxy`)).toBe(false)
  expect(policies.has(duplicate)).toBe(false)
  expect(policies.has(invalid)).toBe(false)
  expect(readDesktopAutoPolicy("{").size).toBe(0)
})

/** Supplies the minimum catalog facts required by the text Auto profile. */
function chat(id: string): ProviderModel {
  return { id, type: "chat", inputModalities: ["text"], outputModalities: ["text"], capabilities: { tools: "supported" } }
}

test("verified catalog IDs produce one deterministic assignment per effort", () => {
  const result = resolveDesktopAutoProfile(policy, [chat(full), chat("unknown/model"), chat(mini), chat(nano)])
  expect(result).toEqual({
    autoModels: { low: nano, standard: mini, high: full },
    autoWorkerModels: { standard: nano, high: mini },
    modelIds: [nano, mini, full],
    policyVersion: policy.version,
  })
})

test("the same policy admits verified aliases and rejects unknown IDs", () => {
  expect(resolveDesktopAutoProfile(policy, [chat("alias/low"), chat("alias/standard"), chat("alias/high")])).toMatchObject({
    autoModels: { low: "alias/low", standard: "alias/standard", high: "alias/high" },
    autoWorkerModels: { standard: "alias/low", high: "alias/standard" },
  })
  expect(resolveDesktopAutoProfile(policy, [chat("unknown/low")])).toMatchObject({
    autoModels: {},
    autoWorkerModels: {},
    modelIds: [],
  })
})

test.each([
  { model: { id: mini } },
  { model: { ...chat(mini), capabilities: { tools: "unknown" } } },
  { model: { ...chat(mini), capabilities: { tools: "ignored" } } },
  { model: { ...chat(mini), type: "image" } },
  { model: { ...chat(mini), inputModalities: ["image"] } },
  { model: { ...chat(mini), outputModalities: ["image"] } },
  { model: chat("Fixture/standard") },
] satisfies { model: ProviderModel }[])("Auto leaves Standard unavailable for incompatible catalog facts %#", ({ model }) => {
  expect(resolveDesktopAutoProfile(policy, [chat(nano), model, chat(full)])).toEqual({
    autoModels: { low: nano, high: full },
    autoWorkerModels: {},
    modelIds: [nano, full],
    policyVersion: policy.version,
  })
})

test("conflicting duplicates cannot promote a model and agreeing duplicates do not repeat it", () => {
  const conflict: ProviderModel = { ...chat(mini), capabilities: { tools: "rejected" } }
  for (const models of [[chat(mini), conflict], [conflict, chat(mini)]]) {
    const result = resolveDesktopAutoProfile(policy, [...models, chat(nano), chat(nano)])
    expect(result.autoModels).toEqual({ low: nano })
    expect(result.autoWorkerModels).toEqual({})
    expect(result.modelIds).toEqual([nano])
  }
})

test("keeps Decision available when no lighter Worker can be assigned", () => {
  expect(resolveDesktopAutoProfile(policy, [chat(full)])).toMatchObject({
    autoModels: { high: full },
    autoWorkerModels: {},
    modelIds: [full],
  })
})

test("an ID declared in two classes cannot be used for either effort", () => {
  const conflicting = { ...policy, classes: { ...policy.classes, standard: [nano] } }
  expect(resolveDesktopAutoProfile(conflicting, [chat(nano), chat(full)])).toMatchObject({
    autoModels: { high: full },
    autoWorkerModels: {},
  })
})

test("only explicit loopback authorities allow plain HTTP, and a resource URL is not an API base", () => {
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    const url = "http://" + host + ":8080/v1"
    expect(normalizeBaseUrl(url + "/")).toBe(url)
  }
  for (const url of [
    "http://intranet:8000/v1", "http://127.0.0.1.test/v1", "http://localhost@example.test/v1",
    "http://127.1:8080/v1", "http://0.0.0.0:8000", "http://localhost/v1?foo=1", "http://localhost:0/v1",
    "https://example.test/v1/chat/completions", "https://example.test/v1/models/",
  ]) expect(normalizeBaseUrl(url)).toBeUndefined()
})
