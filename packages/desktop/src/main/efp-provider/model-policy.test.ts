import { expect, test } from "bun:test"
import { ProviderPresets, type ProviderModel } from "@opencode/schema/efp-desktop-provider"
import { resolveDesktopAutoProfile } from "./model-policy"

const endpoint = ProviderPresets.polza.baseUrl
const nano = "openai/gpt-4.1-nano"
const mini = "openai/gpt-4.1-mini"
const full = "openai/gpt-4.1"

/** Supplies the minimum catalog facts required by the text Auto profile. */
function chat(id: string): ProviderModel {
  return { id, type: "chat", inputModalities: ["text"], outputModalities: ["text"], capabilities: { tools: "supported" } }
}

test("the reviewed Polza IDs produce one deterministic assignment per effort", () => {
  const result = resolveDesktopAutoProfile("polza", endpoint, [chat(full), chat("unknown/model"), chat(mini), chat(nano)])
  expect(result).toEqual({
    autoModels: { low: nano, standard: mini, high: full },
    autoWorkerModels: { standard: nano, high: mini },
    modelIds: [nano, mini, full],
    policyVersion: "desktop-auto-profile-v1",
  })
})

test.each([
  { kind: "custom", url: endpoint },
  { kind: "openrouter", url: endpoint },
  { kind: "polza", url: "https://example.test/api/v1" },
] as const)("Auto is unavailable for an unreviewed connection $kind $url", ({ kind, url }) => {
  expect(resolveDesktopAutoProfile(kind, url, [chat(nano), chat(mini), chat(full)])).toMatchObject({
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
  { model: chat("OpenAI/gpt-4.1-mini") },
] satisfies { model: ProviderModel }[])("Auto leaves Standard unavailable for incompatible catalog facts %#", ({ model }) => {
  expect(resolveDesktopAutoProfile("polza", endpoint, [chat(nano), model, chat(full)])).toEqual({
    autoModels: { low: nano, high: full },
    autoWorkerModels: {},
    modelIds: [nano, full],
    policyVersion: "desktop-auto-profile-v1",
  })
})

test("conflicting duplicates cannot promote a model and agreeing duplicates do not repeat it", () => {
  const conflict: ProviderModel = { ...chat(mini), capabilities: { tools: "rejected" } }
  for (const models of [[chat(mini), conflict], [conflict, chat(mini)]]) {
    const result = resolveDesktopAutoProfile("polza", endpoint, [...models, chat(nano), chat(nano)])
    expect(result.autoModels).toEqual({ low: nano })
    expect(result.autoWorkerModels).toEqual({})
    expect(result.modelIds).toEqual([nano])
  }
})

test("keeps Decision available when no lighter Worker can be assigned", () => {
  expect(resolveDesktopAutoProfile("polza", endpoint, [chat(full)])).toMatchObject({
    autoModels: { high: full },
    autoWorkerModels: {},
    modelIds: [full],
  })
})
