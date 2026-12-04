import { expect, test } from "bun:test"
import { Effect, Layer, Redacted } from "effect"
import { efpDesktopAutoModelId, type EfpDesktopAutoModels } from "@opencode/schema/efp-desktop-runtime"
import { startDesktopModelBroker } from "./broker"
import { protectCompletionResponse } from "./broker-response"
import { DesktopProvider, type ProviderRecord } from "./service"

const key = "efp-broker-fixture-only"
const model = "example/admitted"
const encode = new TextEncoder()
const decode = new TextDecoder()

/** Replaces persistence and upstream transport while exercising a real loopback server and its scope. */
function fixture(upstream: (url: string, init: RequestInit) => Promise<Response>) {
  let record: ProviderRecord | null = null
  return {
    retargetModel(next: string) {
      if (!record) throw new Error("Missing stored fixture")
      record = { ...record, profile: { ...record.profile, modelId: next } }
    },
    retargetAdditional(modelIds: readonly string[]) {
      if (!record) throw new Error("Missing stored fixture")
      record = { ...record, profile: { ...record.profile, modelIds } }
    },
    retargetAutoWorker(autoWorkerModels: EfpDesktopAutoModels) {
      if (!record) throw new Error("Missing stored fixture")
      record = { ...record, profile: { ...record.profile, autoWorkerModels } }
    },
    simulateLegacyCredential() {
      if (!record) throw new Error("Missing stored fixture")
      const { modelIds: _modelIds, autoModels: _autoModels, ...stored } = JSON.parse(decode.decode(record.encrypted))
      record = { ...record, encrypted: encode.encode(JSON.stringify(stored)) }
    },
    layer: DesktopProvider.layer.pipe(
      Layer.provide(
        Layer.succeed(DesktopProvider.Dependencies, {
          read: () => Effect.sync(() => record),
          write: (value) =>
            Effect.sync(() => {
              record = value
            }),
          encrypt: (value) => Effect.succeed(encode.encode(Redacted.value(value))),
          decrypt: (value) => Effect.succeed(Redacted.make(decode.decode(value))),
          fetch: upstream,
        }),
      ),
    ),
  }
}

/** Starts a broker around the test's approved connection. */
const startFixture = Effect.gen(function* () {
  const provider = yield* DesktopProvider.Service
  const profile = yield* provider.save({
    kind: "custom",
    name: "Fixture",
    baseUrl: "https://provider.test/v1",
    modelId: model,
    key,
    expectedRevision: null,
  })
  const broker = yield* startDesktopModelBroker
  return {
    url: broker.url + "/v1/chat/completions",
    headers: {
      Authorization: "Bearer " + Redacted.value(broker.token),
      "Content-Type": "application/json",
      "X-EFP-Profile-Revision": profile.revision,
    },
  }
})

test("admits only a private authorized revision and the sealed saved model", async () => {
  const calls: { url: string; init: RequestInit }[] = []
  const local = fixture(async (url, init) => {
    calls.push({ url, init })
    return Response.json({ choices: [] })
  })
  const address = await Effect.gen(function* () {
    const broker = yield* startFixture
    yield* Effect.promise(async () => {
      const post = (body: { model: string } & Record<string, unknown>, headers: HeadersInit = broker.headers) =>
        fetch(broker.url, { method: "POST", headers, body: JSON.stringify(body) })
      expect((await post({ model }, {})).status).toBe(401)
      expect((await post({ model }, { ...broker.headers, origin: "https://untrusted.test" })).status).toBe(403)
      expect((await post({ model }, { ...broker.headers, "X-EFP-Profile-Revision": "old" })).status).toBe(409)
      expect((await post({ model: "example/other" })).status).toBe(400)
      expect(calls).toHaveLength(0)
      const valid = await post(
        { model, models: ["example/expensive"], route: "fallback", provider: { allow_fallbacks: true }, stream: true },
        { ...broker.headers, "X-Custom-Header": "ignored" },
      )
      expect(valid.status).toBe(200)
      expect(await valid.json()).toEqual({ choices: [] })
      local.retargetModel("example/other")
      expect((await post({ model: "example/other" })).status).toBe(400)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe("https://provider.test/v1/chat/completions")
      expect(calls[0]?.init.redirect).toBe("error")
      expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ model, stream: true })
      expect([...new Headers(calls[0]?.init.headers)]).toEqual([
        ["authorization", "Bearer " + key],
        ["content-type", "application/json"],
      ])
    })
    return broker.url
  }).pipe(Effect.scoped, Effect.provide(local.layer), Effect.runPromise)
  await expect(fetch(address)).rejects.toThrow()
})

test("relays safe SSE frames and only allowed response metadata", async () => {
  const payload = 'data: {"choices":[{"index":0,"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n'
  const local = fixture(
    async () =>
      new Response(payload, {
        headers: { "Content-Type": "text/event-stream", "X-Private": key },
      }),
  )
  await Effect.gen(function* () {
    const broker = yield* startFixture
    yield* Effect.promise(async () => {
      const response = await fetch(broker.url, {
        method: "POST",
        headers: broker.headers,
        body: JSON.stringify({ model }),
      })
      expect(response.headers.get("content-type")).toBe("text/event-stream")
      expect(response.headers.get("x-private")).toBe(null)
      expect(await response.text()).toBe(payload)
    })
  }).pipe(Effect.scoped, Effect.provide(local.layer), Effect.runPromise)
})

test.each([
  ["application/json", '{"value":"\\u0065' + key.slice(1) + '"}'],
  ["application/json", '{"\\u0065' + key.slice(1) + '":"value"}'],
  [
    "text/event-stream",
    'data: {"choices":[{"index":1,"delta":{"content":"\\u0065' +
      key.slice(1, 9) +
      '"}}]}\r\n\r\n' +
      'data: {"choices":[{"index":0,"delta":{"content":"safe"}},{"index":1,"delta":{"content":"' +
      key.slice(9) +
      '"}}]}\r\n\r\n',
  ],
  [
    "text/event-stream",
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\\\u0065' +
      key.slice(1, 9) +
      '"}}]}}]}\n\n' +
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"' +
      key.slice(9) +
      '"}}]}}]}\n\n',
  ],
] as const)("blocks a credential encoded in %s before the first byte", async (type, payload) => {
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode.encode(payload.slice(0, 20)))
        controller.enqueue(encode.encode(payload.slice(20)))
        controller.close()
      },
    }),
    { headers: { "Content-Type": type } },
  )
  const reader = protectCompletionResponse(response, key).body?.getReader()
  if (!reader) throw new Error("Missing test stream")
  await expect(reader.read()).rejects.toThrow("EFP provider completion rejected")
})

test("sanitizes upstream rejections without forwarding their body or redirect headers", async () => {
  const local = fixture(async () => new Response(key, { status: 429, headers: { Location: "https://wrong.test" } }))
  await Effect.gen(function* () {
    const broker = yield* startFixture
    yield* Effect.promise(async () => {
      const response = await fetch(broker.url, {
        method: "POST",
        headers: broker.headers,
        body: JSON.stringify({ model }),
      })
      expect(response.status).toBe(429)
      expect(response.headers.has("location")).toBe(false)
      expect(await response.text()).not.toContain(key)
    })
  }).pipe(Effect.scoped, Effect.provide(local.layer), Effect.runPromise)
})

test("cancels the upstream operation when the local client disconnects", async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const local = fixture(async (_url, init) => {
    if (!init.signal) throw new Error("Expected signal")
    started.resolve(init.signal)
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("Fixture aborted")), { once: true })
    })
  })
  await Effect.gen(function* () {
    const broker = yield* startFixture
    yield* Effect.promise(async () => {
      const controller = new AbortController()
      const request = fetch(broker.url, {
        method: "POST",
        headers: broker.headers,
        body: JSON.stringify({ model }),
        signal: controller.signal,
      }).catch(() => undefined)
      const signal = await started.promise
      const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
      controller.abort()
      await aborted
      await request
      expect(signal.aborted).toBe(true)
    })
  }).pipe(Effect.scoped, Effect.provide(local.layer), Effect.runPromise)
})

test("approves exact additional models and denies tampered or oversized allowlists", async () => {
  const calls: string[] = []
  const local = fixture(async (_url, init) => {
    calls.push(JSON.parse(String(init.body)).model)
    return Response.json({ choices: [] })
  })
  await Effect.gen(function* () {
    const broker = yield* startFixture
    const provider = yield* DesktopProvider.Service
    const current = yield* provider.read()
    if (!current) throw new Error("Missing saved profile")
    const save = { ...current, key: null, expectedRevision: current.revision }
    expect(
      yield* Effect.flip(
        provider.save({
          ...save,
          modelIds: Array.from({ length: 16 }, (_, index) => "vendor/" + index),
        }),
      ),
    ).toBe("invalid-input")
    const approved = yield* provider.save({
      ...save,
      modelIds: [" vendor/general ", model, "vendor/general", "vendor/analysis"],
    })
    expect(approved.modelIds).toEqual(["vendor/general", "vendor/analysis"])
    yield* Effect.promise(async () => {
      const post = (selection: string) =>
        fetch(broker.url, {
          method: "POST",
          headers: { ...broker.headers, "X-EFP-Profile-Revision": approved.revision },
          body: JSON.stringify({ model: selection }),
        })
      expect((await post("vendor/general")).status).toBe(200)
      expect((await post("vendor/other")).status).toBe(400)
      local.retargetAdditional(["vendor/general", "vendor/other"])
      expect((await post("vendor/other")).status).toBe(400)
      expect((await post(model)).status).toBe(400)
      expect(calls).toEqual(["vendor/general"])
    })
  }).pipe(Effect.scoped, Effect.provide(local.layer), Effect.runPromise)
})

test("keeps a legacy sealed primary model usable without any additional models", async () => {
  const local = fixture(async () => Response.json({ choices: [] }))
  await Effect.gen(function* () {
    const broker = yield* startFixture
    local.simulateLegacyCredential()
    yield* Effect.promise(async () => {
      const response = await fetch(broker.url, {
        method: "POST",
        headers: broker.headers,
        body: JSON.stringify({ model }),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ choices: [] })
    })
  }).pipe(Effect.scoped, Effect.provide(local.layer), Effect.runPromise)
})

test("seals only expressly approved Auto assignments and rejects profile tampering", async () => {
  const calls: string[] = []
  const local = fixture(async (_url, init) => {
    calls.push(JSON.parse(String(init.body)).model)
    return Response.json({ choices: [] })
  })
  await Effect.gen(function* () {
    const broker = yield* startFixture
    const provider = yield* DesktopProvider.Service
    const current = yield* provider.read()
    if (!current) throw new Error("Missing saved profile")
    const save = { ...current, key: null, expectedRevision: current.revision }
    const alias = efpDesktopAutoModelId("standard")
    expect(yield* Effect.flip(provider.save({ ...save, modelId: alias }))).toBe("invalid-input")
    expect(yield* Effect.flip(provider.save({ ...save, modelIds: [alias] }))).toBe("invalid-input")
    expect(yield* Effect.flip(provider.save({ ...save, autoModels: { standard: "vendor/unapproved" } }))).toBe(
      "invalid-input",
    )
    expect(yield* Effect.flip(provider.save({ ...save, autoWorkerModels: { standard: model } }))).toBe("invalid-input")
    expect(
      yield* Effect.flip(
        provider.save({
          ...save,
          autoModels: { standard: model },
          autoWorkerModels: { standard: "vendor/unapproved" },
        }),
      ),
    ).toBe("invalid-input")
    const approved = yield* provider.save({
      ...save,
      modelIds: ["vendor/balanced"],
      autoModels: { low: model, standard: "vendor/balanced" },
      autoWorkerModels: { standard: model },
    })
    expect(approved.autoModels).toEqual({ low: model, standard: "vendor/balanced" })
    expect(approved.autoWorkerModels).toEqual({ standard: model })
    yield* Effect.promise(async () => {
      const post = (selection: string) =>
        fetch(broker.url, {
          method: "POST",
          headers: { ...broker.headers, "X-EFP-Profile-Revision": approved.revision },
          body: JSON.stringify({ model: selection }),
        })
      expect((await post("vendor/balanced")).status).toBe(200)
      expect((await post(alias)).status).toBe(400)
      local.retargetAutoWorker({ standard: "vendor/balanced" })
      expect((await post(model)).status).toBe(400)
      expect(calls).toEqual(["vendor/balanced"])
    })
  }).pipe(Effect.scoped, Effect.provide(local.layer), Effect.runPromise)
})
