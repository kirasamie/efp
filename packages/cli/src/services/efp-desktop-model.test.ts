import { expect, test } from "bun:test"
import { Redacted } from "effect"
import { efpDesktopModelUrl } from "@opencode/schema/efp-desktop-runtime"
import { createEfpDesktopModel, desktopProviderConfig } from "./efp-desktop-model"

const fixture = {
  url: "http://127.0.0.1:49153",
  token: Redacted.make("fixture-broker-token"),
  revision: "fixture-revision",
  modelId: "fixture/model",
  modelIds: ["fixture/secondary"] as const,
}

test("forwards the exact chat body and streams the reply, with credentials scoped to a private transport", async () => {
  const model = createEfpDesktopModel(fixture, async (input, init) => {
    expect(input).toBe(fixture.url + "/v1/chat/completions")
    expect(init?.redirect).toBe("error")
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer fixture-broker-token")
    expect(headers.get("x-efp-profile-revision")).toBe(fixture.revision)
    expect(headers.get("x-opencode-project")).toBeNull()
    expect(await new Response(init?.body).text()).toBe('{"model":"fixture/secondary"}')
    return new Response("data: fixture\n\n", { headers: { "content-type": "text/event-stream" } })
  })

  const response = await model.fetch(efpDesktopModelUrl + "/chat/completions", {
    method: "POST",
    headers: { Authorization: "wrong", "X-OpenCode-Project": "local-project" },
    body: '{"model":"fixture/secondary"}',
  })
  expect(model.modelId).toBe(fixture.modelId)
  expect(model.modelIds).toEqual(fixture.modelIds)
  expect(await response.text()).toBe("data: fixture\n\n")
})

test("rejects workspace URL changes and non-chat methods before contacting the broker", async () => {
  let calls = 0
  const model = createEfpDesktopModel(fixture, async () => {
    calls++
    return new Response()
  })
  const body = { method: "POST", body: "{}" }
  await expect(model.fetch("https://other.invalid/v1/chat/completions", body)).rejects.toThrow("approved chat route")
  await expect(model.fetch(efpDesktopModelUrl + "/chat/completions?override=1", body)).rejects.toThrow(
    "approved chat route",
  )
  await expect(model.fetch(efpDesktopModelUrl + "/chat/completions")).rejects.toThrow("approved chat route")
  expect(calls).toBe(0)
})

test("propagates cancellation and never retries the broker request", async () => {
  const abort = new AbortController()
  let calls = 0
  const model = createEfpDesktopModel(fixture, async (_input, init) => {
    calls++
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
    })
  })
  const response = model.fetch(efpDesktopModelUrl + "/chat/completions", {
    method: "POST",
    body: "{}",
    signal: abort.signal,
  })
  abort.abort()
  await expect(response).rejects.toThrow("cancelled")
  expect(calls).toBe(1)
})

test("registers human-readable Auto aliases only for assigned, approved model IDs", () => {
  const model = createEfpDesktopModel({
    ...fixture,
    autoModels: { low: fixture.modelId, high: "not-approved", standard: "fixture/secondary" },
    autoWorkerModels: { standard: fixture.modelId },
  })
  expect(model.autoModels?.standard).toBe("fixture/secondary")
  expect(model.autoWorkerModels?.standard).toBe(fixture.modelId)
  const config = desktopProviderConfig(model)
  expect(config).not.toContain(Redacted.value(fixture.token))
  expect(config).not.toContain(fixture.url)
  expect(config).toContain('"efp-auto:low":{"name":"Auto · Low"')
  expect(config).toContain('"efp-auto:standard":{"name":"Auto · Standard"')
  expect(config).not.toContain("efp-auto:high")
})
