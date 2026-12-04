import { expect, test } from "bun:test"
import type { ProviderSave } from "@opencode/schema/efp-desktop-provider"
import { Effect, Exit, Fiber, Layer, Redacted } from "effect"

import { DesktopProvider, type ProviderRecord } from "./service"

const custom: ProviderSave = {
  kind: "custom",
  name: "Example",
  baseUrl: "https://api.example.test/v1",
  modelId: null,
  key: "fixture-credential",
  expectedRevision: null,
}

const polza: ProviderSave = { ...custom, kind: "polza", baseUrl: "https://polza.ai/api/v1/" }
const openrouter: ProviderSave = { ...custom, kind: "openrouter", baseUrl: "https://openrouter.ai/api/v1/" }

function fixture(
  fetch: (url: string, init: RequestInit) => Promise<Response> = async () => {
    throw new Error("Unexpected network request")
  },
) {
  let stored: ProviderRecord | null = null
  let decryptions = 0
  const dependencies = Layer.succeed(DesktopProvider.Dependencies, {
    read: () => Effect.sync(() => stored),
    write: (record) =>
      Effect.sync(() => {
        stored = record
      }),
    encrypt: (secret) => Effect.sync(() => new TextEncoder().encode(Redacted.value(secret))),
    decrypt: (encrypted) =>
      Effect.sync(() => {
        decryptions++
        return Redacted.make(new TextDecoder().decode(encrypted))
      }),
    fetch,
  })
  return {
    layer: DesktopProvider.layer.pipe(Layer.provide(dependencies)),
    decryptions: () => decryptions,
    encrypted: () => stored?.encrypted,
    replaceEncrypted: (encrypted: Uint8Array) => {
      if (!stored) throw new Error("Missing fixture profile")
      stored = { ...stored, encrypted }
    },
    retarget: (baseUrl: string) => {
      if (!stored) throw new Error("Missing fixture profile")
      stored = { ...stored, profile: { ...stored.profile, baseUrl } }
    },
  }
}

test("retains a saved key only for its canonical provider endpoint, and returns metadata alone", async () => {
  const local = fixture()
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    expect(yield* service.read()).toBe(null)
    const first = yield* service.save(polza)
    expect(first).toEqual({
      kind: "polza",
      name: "Example",
      baseUrl: "https://polza.ai/api/v1",
      modelId: null,
      hasKey: true,
      revision: first.revision,
    })
    const updated = yield* service.save({
      ...polza,
      key: null,
      modelId: "vendor/chat",
      expectedRevision: first.revision,
    })
    expect(updated.modelId).toBe("vendor/chat")
    expect(yield* Effect.flip(service.save({ ...custom, key: null, expectedRevision: updated.revision }))).toBe(
      "key-required",
    )
    expect(yield* Effect.flip(service.save({ ...polza, baseUrl: custom.baseUrl }))).toBe("invalid-input")
    expect(yield* Effect.flip(service.save({ ...openrouter, baseUrl: polza.baseUrl }))).toBe("invalid-input")
    expect(yield* Effect.flip(service.save({ ...openrouter, key: null, expectedRevision: updated.revision }))).toBe(
      "key-required",
    )
    expect(yield* Effect.flip(service.save({ ...custom, baseUrl: custom.baseUrl + "?" }))).toBe("invalid-input")
    expect(yield* Effect.flip(service.save({ ...custom, name: "x".repeat(121) }))).toBe("invalid-input")
    expect(yield* Effect.flip(service.save({ ...custom, baseUrl: custom.baseUrl + "/" + "x".repeat(2048) }))).toBe(
      "invalid-input",
    )
    expect((yield* service.read())?.kind).toBe("polza")
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
  expect(local.decryptions()).toBe(1)
})

test.each([
  {
    input: openrouter,
    path: "https://openrouter.ai/api/v1/models",
    authorization: "Bearer fixture-credential",
    decryptions: 1,
  },
  {
    input: polza,
    path: "https://polza.ai/api/v1/models?type=chat&include_providers=true&include_capabilities=true",
    authorization: null,
    decryptions: 0,
  },
  {
    input: custom,
    path: "https://api.example.test/v1/models",
    authorization: "Bearer fixture-credential",
    decryptions: 1,
  },
])("catalog authorization follows the saved profile $input.kind", async (row) => {
  const local = fixture(async (url, init) => {
    expect(url).toBe(row.path)
    expect(init).toMatchObject({ method: "GET", redirect: "error" })
    expect(new Headers(init.headers).get("authorization")).toBe(row.authorization)
    return Response.json({ ignored: true, data: [{ id: "vendor/chat" }, { id: "vendor/chat" }, { id: "bad\nid" }] })
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(row.input)
    expect(yield* service.catalog(saved.revision)).toEqual([{ id: "vendor/chat" }])
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
  expect(local.decryptions()).toBe(row.decryptions)
})

test("the explicit key probe accepts a provider completion but returns none of its content", async () => {
  const local = fixture(async (_url, init) => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-credential")
    return Response.json({ choices: [{ message: { role: "assistant", content: "OK." } }] })
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(custom)
    expect(yield* service.probe(saved.revision, "vendor/chat")).toBeUndefined()
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("catalog retains declared capabilities and tolerates missing or unfamiliar metadata", async () => {
  const local = fixture(async () => Response.json({
    data: [
      {
        id: "vendor/known",
        type: "chat",
        architecture: { input_modalities: ["text", "image", "text", "other"], output_modalities: ["text"] },
        top_provider: {
          capabilities: {
            tools: { status: "rejected" },
            json_schema_strict: { status: "ignored" },
            reasoning_effort: { status: "supported", values: ["low", "high", "new-value"] },
          },
        },
      },
      { id: "vendor/unknown", type: "other", architecture: null, top_provider: { capabilities: { tools: "yes" } } },
      { id: "vendor/id-only" },
    ],
  }))
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(polza)
    expect(yield* service.catalog(saved.revision)).toEqual([
      {
        id: "vendor/known",
        type: "chat",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        capabilities: {
          tools: "rejected",
          jsonSchemaStrict: "ignored",
          reasoningEffort: "supported",
          reasoningEffortValues: ["low", "high"],
        },
      },
      { id: "vendor/unknown" },
      { id: "vendor/id-only" },
    ])
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("catalog discards the response if its saved revision changes during the request", async () => {
  const pending = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  const local = fixture(() => {
    started.resolve()
    return pending.promise
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const first = yield* service.save(polza)
    const loading = yield* Effect.forkChild(Effect.flip(service.catalog(first.revision)))
    yield* Effect.promise(() => started.promise)
    yield* service.save({ ...polza, name: "Renamed", key: null, expectedRevision: first.revision })
    pending.resolve(Response.json({ data: [{ id: "vendor/obsolete" }] }))
    expect(yield* Fiber.join(loading)).toBe("stale-profile")
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("automatic settings accept only server-selected models and load the catalog without generation", async () => {
  const calls: string[] = []
  const usable = {
    id: "openai/gpt-4.1-mini",
    type: "chat",
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    top_provider: { capabilities: { tools: { status: "supported" } } },
  }
  const conflicted = { ...usable, id: "openai/gpt-4.1" }
  const local = fixture(async (_url, init) => {
    calls.push(init.method ?? "")
    expect(new Headers(init.headers).get("authorization")).toBeNull()
    return Response.json({ data: [usable, conflicted, { id: conflicted.id }] })
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    expect(yield* Effect.flip(service.save({ ...polza, assignmentMode: "automatic", modelId: "direct" }))).toBe(
      "invalid-input",
    )
    const saved = yield* service.save({ ...polza, assignmentMode: "automatic" })
    expect(calls).toEqual([])
    const result = yield* service.configureAuto(saved.revision)
    expect(calls).toEqual(["GET"])
    expect(result.profile.revision).not.toBe(saved.revision)
    expect(result.profile).toMatchObject({
      assignmentMode: "automatic",
      policyVersion: "desktop-auto-profile-v1",
      modelIds: [usable.id],
      autoModels: { standard: usable.id },
    })
    expect(result.models.find((model) => model.id === conflicted.id)).toEqual({ id: conflicted.id })
    expect(yield* service.read()).toEqual(result.profile)
    expect(yield* Effect.flip(service.configureAuto(saved.revision))).toBe("stale-profile")
    expect(calls).toEqual(["GET"])
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("a delayed automatic catalog cannot overwrite a subsequent manual save", async () => {
  const pending = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  const local = fixture(() => {
    started.resolve()
    return pending.promise
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...polza, assignmentMode: "automatic" })
    const loading = yield* Effect.forkChild(Effect.flip(service.configureAuto(saved.revision)))
    yield* Effect.promise(() => started.promise)
    const manual = yield* service.save({
      ...polza,
      modelId: "manual/choice",
      key: null,
      assignmentMode: "manual",
      expectedRevision: saved.revision,
    })
    pending.resolve(Response.json({ data: [] }))
    expect(yield* Fiber.join(loading)).toBe("stale-profile")
    expect(yield* service.read()).toEqual(manual)
    expect(yield* Effect.flip(service.configureAuto(manual.revision))).toBe("invalid-input")
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("automatic configuration rejects a previously sealed key replayed after rotation", async () => {
  const local = fixture()
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const first = yield* service.save({ ...polza, assignmentMode: "automatic" })
    const old = local.encrypted()
    if (!old) throw new Error("Missing encrypted fixture")
    const rotated = yield* service.save({
      ...polza,
      assignmentMode: "automatic",
      key: "rotated-fixture-key",
      expectedRevision: first.revision,
    })
    local.replaceEncrypted(old)
    expect(yield* Effect.flip(service.configureAuto(rotated.revision))).toBe("storage-unavailable")
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("catalog loading rejects an oversized response and cancels its stream", async () => {
  let cancelled = false
  const local = fixture(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)),
          cancel: () => {
            cancelled = true
          },
        }),
      ),
  )
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(custom)
    expect(yield* Effect.flip(service.catalog(saved.revision))).toBe("catalog-unavailable")
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
  expect(cancelled).toBe(true)
})

test("an authenticated catalog cannot return an echoed bearer credential as a model ID", async () => {
  const local = fixture(async (_url, init) => {
    const secret = new Headers(init.headers).get("authorization")?.slice("Bearer ".length)
    if (!secret) throw new Error("Missing synthetic test credential")
    return Response.json({ data: [{ id: secret }, { id: "vendor/" + secret }, { id: "vendor/chat" }] })
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(custom)
    expect(yield* service.catalog(saved.revision)).toEqual([{ id: "vendor/chat" }])
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test.each([
  { status: 401, error: "unauthorized" },
  { status: 429, error: "rate-limited" },
  { status: 502, error: "request-failed" },
])("probe for status $status sends one synthetic bounded request and keeps errors typed", async (row) => {
  const seen: RequestInit[] = []
  const local = fixture(async (url, init) => {
    expect(url).toBe("https://api.example.test/v1/chat/completions")
    seen.push(init)
    return new Response("Untrusted upstream diagnostic", { status: row.status })
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(custom)
    expect(yield* Effect.flip(service.probe(saved.revision, " "))).toBe("invalid-input")
    expect(yield* Effect.flip(service.probe(saved.revision, "vendor/chat"))).toBe(row.error)
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatchObject({ method: "POST", redirect: "error" })
  expect(JSON.parse(String(seen[0]?.body))).toEqual({
    model: "vendor/chat",
    messages: [{ role: "user", content: "Reply OK." }],
    max_tokens: 4,
    stream: false,
  })
})

test("interrupting catalog loading aborts the provider request", async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const local = fixture(async (_url, init) => {
    if (!init.signal) throw new Error("Missing cancellation signal")
    started.resolve(init.signal)
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true })
    })
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(custom)
    const fiber = yield* Effect.forkChild(service.catalog(saved.revision))
    const signal = yield* Effect.promise(() => started.promise)
    yield* Fiber.interrupt(fiber)
    expect(signal.aborted).toBe(true)
    expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true)
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("an older window cannot replace the profile or send requests using a newer connection", async () => {
  let requests = 0
  const local = fixture(async () => {
    requests++
    return Response.json({ data: [] })
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const first = yield* service.save(custom)
    const second = yield* service.save({
      ...custom,
      baseUrl: "https://second.example.test/v1",
      expectedRevision: first.revision,
    })
    expect(second.revision).not.toBe(first.revision)
    expect(yield* Effect.flip(service.save({ ...custom, expectedRevision: first.revision }))).toBe("stale-profile")
    expect(yield* Effect.flip(service.catalog(first.revision))).toBe("stale-profile")
    expect(yield* Effect.flip(service.probe(first.revision, "vendor/chat"))).toBe("stale-profile")
    expect(yield* service.read()).toEqual(second)
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
  expect(requests).toBe(0)
  expect(local.decryptions()).toBe(0)
})

test.each([
  { input: custom, error: "storage-unavailable" },
  { input: openrouter, error: "invalid-input" },
])("a changed saved endpoint for $input.kind never receives the sealed credential", async (row) => {
  let requests = 0
  const local = fixture(async () => {
    requests++
    return Response.json({ data: [] })
  })
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(row.input)
    local.retarget("https://second.example.test/v1")
    expect(yield* Effect.flip(service.catalog(saved.revision))).toBe(row.error)
    expect(yield* Effect.flip(service.probe(saved.revision, "vendor/chat"))).toBe(row.error)
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
  expect(requests).toBe(0)
})
