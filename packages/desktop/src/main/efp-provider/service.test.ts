import { expect, test } from "bun:test"
import type { ProviderCatalogSnapshot, ProviderSave } from "@opencode/schema/efp-desktop-provider"
import { Effect, Exit, Fiber, Layer, Redacted } from "effect"
import { TestClock } from "effect/testing"

import { readDesktopAutoPolicy, type DesktopAutoPolicy } from "./model-policy"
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

const policies = readDesktopAutoPolicy(JSON.stringify({
  version: "desktop-auto-profile-v1",
  connections: {
    [polza.baseUrl.slice(0, -1)]: { low: ["fixture/lean"], standard: ["fixture/standard"], high: ["fixture/rich"] },
    [custom.baseUrl]: { low: [], standard: ["fixture/verified-standard"], high: [] },
  },
}))

function fixture(
  fetch: (url: string, init: RequestInit) => Promise<Response> = async () => {
    throw new Error("Unexpected network request")
  },
  autoPolicy: (baseUrl: string) => DesktopAutoPolicy | undefined = (baseUrl) => policies.get(baseUrl),
) {
  let stored: ProviderRecord | null = null
  let catalog: ProviderCatalogSnapshot | null = null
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
    autoPolicy,
    catalogStore: {
      read: (revision) => Effect.sync(() => catalog?.revision === revision ? catalog : null),
      replace: (value) => Effect.sync(() => {
        if (stored?.profile.revision !== value.revision) return
        const sequence = (catalog?.sequence ?? 0) + 1

        const successfulSequence = value.lastFailure === null
          ? sequence
          : catalog?.revision === value.revision ? catalog.successfulSequence : null

        catalog = { ...value, sequence, successfulSequence }
      }),
    },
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
    replacePublicAssignments: (id: string) => {
      if (!stored) throw new Error("Missing fixture profile")
      stored = { ...stored, profile: { ...stored.profile, autoModels: { low: id, high: id }, modelIds: [id] } }
    },
    replaceAssignments: (assignments: Pick<ProviderRecord["profile"], "autoModels" | "modelIds" | "policyVersion">) => {
      if (!stored) throw new Error("Missing fixture profile")
      const credential = JSON.parse(new TextDecoder().decode(stored.encrypted))
      stored = {
        profile: { ...stored.profile, ...assignments },
        encrypted: new TextEncoder().encode(JSON.stringify({ ...credential, ...assignments })),
      }
    },
  }
}

test("startup catch-up is daily, backs off after failures, and detects changes without modifying the profile", async () => {
  const replies = [
    Response.json({ data: [{ id: "vendor/old" }] }),
    new Response(null, { status: 429 }),
    Response.json({ data: Array.from({ length: 2001 }, (_, index) => ({ id: `vendor/model-${index}` })) }),
    Response.json({ data: [{ id: "vendor/new" }] }),
  ]

  let requests = 0

  const local = fixture(async (url, init) => {
    expect(url).toBe(custom.baseUrl + "/models")
    expect(init.method).toBe("GET")

    return replies[requests++]!
  })

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const profile = yield* service.save({ ...custom, modelId: "vendor/manually-pinned" })
    expect(yield* service.snapshot(profile.revision)).toBeNull()
    yield* service.refreshCatalogIfDue
    const initial = yield* service.snapshot(profile.revision)
    expect(initial).toMatchObject({ models: [{ id: "vendor/old" }], addedIds: [], lastFailure: null })
    yield* TestClock.adjust("23 hours")
    yield* service.refreshCatalogIfDue
    expect(requests).toBe(1)
    yield* TestClock.adjust("1 hour")
    yield* service.refreshCatalogIfDue
    expect(yield* service.snapshot(profile.revision)).toMatchObject({
      models: [{ id: "vendor/old" }], refreshedAt: initial!.refreshedAt, lastFailure: "rate-limited",
    })
    yield* service.refreshCatalogIfDue
    expect(requests).toBe(2)
    yield* TestClock.adjust("5 minutes")
    yield* service.refreshCatalogIfDue
    expect(yield* service.snapshot(profile.revision)).toMatchObject({
      models: [{ id: "vendor/old" }], lastFailure: "catalog-unavailable",
    })
    yield* TestClock.adjust("9 minutes")
    yield* service.refreshCatalogIfDue
    expect(requests).toBe(3)
    yield* TestClock.adjust("1 minute")
    yield* service.refreshCatalogIfDue
    expect(yield* service.snapshot(profile.revision)).toMatchObject({
      models: [{ id: "vendor/new" }], addedIds: ["vendor/new"], unavailableIds: ["vendor/old"], lastFailure: null,
    })
    expect(yield* service.read()).toEqual(profile)
  }).pipe(Effect.provide(local.layer), Effect.provide(TestClock.layer()), Effect.runPromise)
})

test("a profile replacement discards stale refreshes, and explicit load seeds the new revision", async () => {
  const pending = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  let requests = 0

  const local = fixture(async () => {
    if (++requests > 1) return Response.json({ data: [{ id: "vendor/current" }] })
    started.resolve()

    return pending.promise
  })

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const previous = yield* service.save(custom)
    const refresh = yield* Effect.forkChild(service.refreshCatalogIfDue)
    yield* Effect.promise(() => started.promise)
    const current = yield* service.save({ ...custom, key: "rotated", expectedRevision: previous.revision })
    pending.resolve(Response.json({ data: [{ id: "vendor/stale" }] }))
    yield* Fiber.join(refresh)
    expect(yield* Effect.flip(service.snapshot(previous.revision))).toBe("stale-profile")
    expect(yield* service.snapshot(current.revision)).toBeNull()
    yield* service.catalog(current.revision)
    expect(yield* service.snapshot(current.revision)).toMatchObject({ models: [{ id: "vendor/current" }] })
    yield* service.refreshCatalogIfDue
    expect(requests).toBe(2)
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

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
    expect(yield* Effect.flip(service.save({ ...openrouter, key: null, expectedRevision: updated.revision }))).toBe(
      "key-required",
    )
    expect(yield* Effect.flip(service.save({ ...custom, baseUrl: custom.baseUrl + "?" }))).toBe("invalid-input")
    expect(yield* Effect.flip(service.save({ ...custom, name: "x".repeat(121) }))).toBe("invalid-input")
    expect(yield* Effect.flip(service.save({ ...custom, baseUrl: custom.baseUrl + "/" + "x".repeat(2048) }))).toBe(
      "invalid-input",
    )

    const migrated = yield* service.save({
      ...polza, kind: "custom", name: "", key: null, expectedRevision: updated.revision,
    })

    expect(migrated).toMatchObject({ kind: "custom", name: "polza.ai", hasKey: true })
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
  expect(local.decryptions()).toBe(2)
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
    path: "https://polza.ai/api/v1/models",
    authorization: "Bearer fixture-credential",
    decryptions: 1,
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
    expect((yield* service.catalog(saved.revision)).models).toEqual([{ id: "vendor/chat" }])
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
    expect((yield* service.catalog(saved.revision)).models).toEqual([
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

test.each([
  { connection: polza, id: "fixture/standard", facts: { type: "chat", top_provider: { capabilities: { tools: { status: "supported" } } } } },
  { connection: custom, id: "fixture/verified-standard", facts: { supported_parameters: ["tools"] } },
])("automatic settings load verified catalog IDs without generation for $connection.kind", async ({ connection, id, facts }) => {
  const calls: string[] = []

  const usable = {
    id,
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    ...facts,
  }

  const conflicted = { ...usable, id: "fixture/rich" }

  const local = fixture(async (_url, init) => {
    calls.push(init.method ?? "")
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-credential")

    return Response.json({ data: [usable, conflicted, { id: conflicted.id }] })
  })

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    expect(yield* Effect.flip(service.save({ ...connection, assignmentMode: "automatic", modelId: "direct" }))).toBe(
      "invalid-input",
    )
    const saved = yield* service.save({ ...connection, assignmentMode: "automatic" })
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
    expect(result.models.find((model) => model.id === conflicted.id)).toEqual({ id: conflicted.id, conflicting: true })
    expect(yield* service.read()).toEqual(result.profile)
    expect(yield* Effect.flip(service.configureAuto(saved.revision))).toBe("stale-profile")
    expect(calls).toEqual(["GET"])
    expect((yield* service.configureAuto(result.profile.revision)).profile).toEqual(result.profile)
    expect(calls).toEqual(["GET", "GET"])
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test.each(["tool-round-trip", "loopback-round-trip", "revoke", "revoke-read", "revoke-probe", "text-only", "unauthorized", "upstream-unavailable"] as const)(
  "calibrates an unknown catalog ID through the saved API: %s",
  async (scenario) => {
    let completions = 0
    let supportsTools = true
    let policy: DesktopAutoPolicy | undefined

    const connection = scenario === "loopback-round-trip"
      ? { ...custom, key: null, baseUrl: "http://localhost:1234/v1" }
      : custom

    const { layer } = fixture(async (url, init) => {
      expect(new Headers(init.headers).get("authorization")).toBe(connection.key ? "Bearer " + connection.key : null)

      if (policy && url.endsWith("/models")) return new Response(null, { status: 503 })

      if (url.endsWith("/models")) return Response.json({
        data: [supportsTools ? { id: "team-coder" } : {
          id: "team-coder", top_provider: { capabilities: { tools: { status: "rejected" } } },
        }],
      })
      expect(url).toBe(connection.baseUrl + "/chat/completions")
      completions++
      const body = JSON.parse(String(init.body))
      expect(body.model).toBe("team-coder")

      if (scenario === "unauthorized") return new Response(null, { status: 401 })

      if (scenario === "upstream-unavailable") return new Response(null, { status: 502 })

      if (scenario === "text-only") {
        return Response.json({ choices: [{ message: { role: "assistant", content: "read_calibration_value" } }] })
      }

      if (completions === 1) {
        expect(body.tool_choice).toBe("auto")

        return Response.json({ choices: [{ message: { role: "assistant", tool_calls: [{
          id: "fixture-call",
          type: "function",
          function: { name: body.tools[0].function.name, arguments: JSON.stringify({ slot: "demo" }) },
        }] } }] })
      }

      expect(body.messages[2]).toMatchObject({ role: "tool", tool_call_id: "fixture-call" })
      const { recordId, base } = JSON.parse(body.messages[2].content)

      if (completions === 2) {
        return Response.json({ choices: [{ message: { role: "assistant", tool_calls: [{
          id: "fixture-adjustment",
          type: "function",
          function: { name: body.tools[1].function.name, arguments: JSON.stringify({ recordId }) },
        }] } }] })
      }

      const { adjustment } = JSON.parse(body.messages[4].content)

      const content = completions === 3
        ? JSON.stringify({ recordId, total: base + adjustment })
        : JSON.stringify({ recordId, action: "ask_approval" })

      return Response.json({ choices: [{ message: { role: "assistant", content } }] })
    }, () => policy)

    await Effect.runPromise(Effect.gen(function* () {
      const service = yield* DesktopProvider.Service
      const initial = yield* service.save({ ...connection, assignmentMode: "automatic" })
      expect((yield* service.configureAuto(initial.revision)).models).toEqual([{ id: "team-coder" }])
      expect(completions).toBe(0)
      const calibration = service.configureAuto(initial.revision, true)

      if (scenario === "text-only" || scenario === "unauthorized" || scenario === "upstream-unavailable") {
        const failure = {
          unauthorized: "unauthorized",
          "text-only": "calibration-no-match",
          "upstream-unavailable": "request-failed",
        }[scenario]

        expect(yield* Effect.flip(calibration)).toBe(failure)
        expect(yield* service.read()).toEqual(initial)
        expect(completions).toBe(1)

        return
      }

      const { profile } = yield* calibration
      expect(profile.autoModels).toEqual({ high: "team-coder" })
      expect(profile.modelIds).toEqual(["team-coder"])

      if (scenario === "tool-round-trip") {
        expect(yield* Effect.flip(service.configureAuto(initial.revision, "continue"))).toBe("stale-profile")
        expect((yield* service.configureAuto(profile.revision, "continue")).profile).toEqual(profile)
        expect(completions).toBe(4)
      }

      expect((yield* service.configureAuto(profile.revision)).profile).toEqual(profile)

      if (scenario === "revoke" || scenario === "revoke-read" || scenario === "revoke-probe") {
        policy = { version: "revoked", classes: { low: [], standard: [], high: [] } }

        const updated = scenario === "revoke-read"
          ? yield* service.read()
          : (yield* service.configureAuto(profile.revision, scenario === "revoke-probe")).profile

        expect(updated?.policyVersion).toBe("revoked")
        expect(updated?.revision).not.toBe(profile.revision)
        expect(updated?.modelIds).toBeUndefined()
        expect(updated?.autoModels).toBeUndefined()
        expect(updated?.autoWorkerModels).toBeUndefined()
        expect(yield* service.read()).toEqual(updated)
        expect(yield* Effect.flip(service.complete(profile.revision, "team-coder", "{}", new AbortController().signal)))
          .toBe("stale-profile")
        expect(completions).toBe(4)

        return
      }

      supportsTools = false
      const { profile: refreshed } = yield* service.configureAuto(profile.revision)
      expect(refreshed.autoModels).toBeUndefined()
      expect(refreshed.modelIds).toBeUndefined()
      expect(completions).toBe(4)
    }).pipe(Effect.provide(layer)))
  },
)

test("revoked completion invalidates the worker permanently without affecting Manual", async () => {
  let policy: DesktopAutoPolicy | undefined = {
    version: "allowed",
    classes: { low: ["worker"], standard: ["decision"], high: [] },
  }

  const revoked = { version: "revoked", classes: { low: [], standard: [], high: [] } }
  const sent: string[] = []

  const local = fixture(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({
      data: ["worker", "decision"].map((id) => ({
        id,
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        supported_parameters: ["tools"],
      })),
    })
    sent.push(JSON.parse(String(init.body)).model)

    return Response.json({ choices: [] })
  }, () => policy)

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    const { profile } = yield* service.configureAuto(saved.revision)
    expect(profile.autoWorkerModels).toEqual({ standard: "worker" })

    const call = (revision: string) =>
      service.complete(revision, "worker", JSON.stringify({ model: "worker" }), new AbortController().signal)

    policy = revoked
    expect(yield* Effect.flip(call(profile.revision))).toBe("stale-profile")
    policy = undefined
    expect(yield* Effect.flip(call(profile.revision))).toBe("stale-profile")
    expect(sent).toEqual([])
    const cleared = yield* service.read()

    if (!cleared) return yield* Effect.die("Missing revoked profile")
    expect(cleared.autoWorkerModels).toBeUndefined()
    expect(cleared.policyVersion).toBe("revoked")
    policy = revoked

    const manual = yield* service.save({
      ...custom, assignmentMode: "manual", modelId: "worker", expectedRevision: cleared.revision,
    })

    expect((yield* call(manual.revision)).ok).toBe(true)
    expect(sent).toEqual(["worker"])
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("repeating setup tries the next batch without exceeding the per-attempt limit", async () => {
  const queried: string[] = []
  const modelIds = ["first", "second", "third", "fourth"]

  const { layer } = fixture(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: modelIds.map((id) => ({ id })) })
    queried.push(JSON.parse(String(init.body)).model)

    return new Response(null, { status: 422 })
  }, () => undefined)

  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    expect(yield* Effect.flip(service.configureAuto(saved.revision, true))).toBe("calibration-no-match")
    expect(queried).toEqual(["first", "fourth"])
    expect(yield* Effect.flip(service.configureAuto(saved.revision, "continue"))).toBe("calibration-no-match")
    expect(queried).toEqual(["first", "fourth", "second", "third"])
  }).pipe(Effect.provide(layer)))
})

test("one Auto approval never repeats exhausted probes and a new explicit attempt can retry", async () => {
  const queried: string[] = []

  const { layer } = fixture(async (url, init) => {
    if (url.endsWith("/models")) {
      queried.push("catalog")

      return Response.json({ data: [{ id: "unsupported" }] })
    }

    queried.push(JSON.parse(String(init.body)).model)

    return new Response(null, { status: 422 })
  }, () => undefined)

  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const { revision } = yield* service.save({ ...custom, assignmentMode: "automatic" })
    expect(yield* Effect.flip(service.configureAuto(revision, true))).toBe("calibration-no-match")
    expect(yield* Effect.flip(service.configureAuto(revision, "continue"))).toBe("calibration-no-match")
    expect(queried).toEqual(["catalog", "unsupported"])
    expect(yield* Effect.flip(service.configureAuto(revision, true))).toBe("calibration-no-match")
    expect(queried).toEqual(["catalog", "unsupported", "catalog", "unsupported"])
  }).pipe(Effect.provide(layer)))
})

test("catalog changes do not restart calibration from previously tried models", async () => {
  const queried: string[] = []
  let modelIds = ["a", "b", "c"]

  const { layer } = fixture(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: modelIds.map((id) => ({ id })) })
    queried.push(JSON.parse(String(init.body)).model)

    return new Response(null, { status: 422 })
  }, () => undefined)

  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    expect(yield* Effect.flip(service.configureAuto(saved.revision, true))).toBe("calibration-no-match")
    modelIds = ["a", "b", "c", "d"]
    expect(yield* Effect.flip(service.configureAuto(saved.revision, true))).toBe("calibration-no-match")
    expect(queried).toEqual(["a", "b", "c", "d"])
  }).pipe(Effect.provide(layer)))
})

test("continues a saved partial Auto profile without probing its assigned model again", async () => {
  const queried: string[] = []

  const local = fixture(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "a" }, { id: "b" }, { id: "c" }] })
    queried.push(JSON.parse(String(init.body)).model)

    return new Response(null, { status: 422 })
  }, () => undefined)

  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    local.replaceAssignments({
      autoModels: { high: "a" },
      modelIds: ["a"],
      policyVersion: "calibration:efforts-v2",
    })
    const result = yield* service.configureAuto(saved.revision, true)
    expect(result.profile.autoModels).toEqual({ high: "a" })
    const exhausted = yield* service.configureAuto(result.profile.revision, "continue")
    expect(exhausted).toEqual(result)
    expect(queried).toEqual(["b", "c"])
  }).pipe(Effect.provide(local.layer)))
})

test("repairs duplicate sealed Auto routes on read without calling the provider", async () => {
  const local = fixture()
  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    local.replaceAssignments({
      autoModels: { low: "same", standard: "same", high: "same" },
      modelIds: ["same"],
      policyVersion: "calibration:efforts-v2",
    })
    const repaired = yield* service.read()
    expect(repaired?.revision).not.toBe(saved.revision)
    expect(repaired?.autoModels).toEqual({ high: "same" })
    expect(yield* service.read()).toEqual(repaired)
  }).pipe(Effect.provide(local.layer)))
})

test("retries a transiently unavailable candidate without repeating the completed paid probe", async () => {
  const queried: string[] = []
  let unavailable = true

  const { layer } = fixture(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "first" }, { id: "second" }] })
    const body = JSON.parse(String(init.body))
    queried.push(body.model)

    if (body.model === "second") return new Response(null, { status: unavailable ? 502 : 422 })

    if (body.messages.length === 1) {
      return Response.json({ choices: [{ message: { role: "assistant", tool_calls: [{
        id: "fixture-call",
        type: "function",
        function: { name: body.tools[0].function.name, arguments: JSON.stringify({ slot: "demo" }) },
      }] } }] })
    }

    if (body.messages.length === 3) {
      const { recordId } = JSON.parse(body.messages[2].content)

      return Response.json({ choices: [{ message: { role: "assistant", tool_calls: [{
        id: "fixture-adjustment",
        type: "function",
        function: { name: body.tools[1].function.name, arguments: JSON.stringify({ recordId }) },
      }] } }] })
    }

    return Response.json({ choices: [{ message: { role: "assistant", content: "stop after Low" } }] })
  }, () => undefined)

  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    expect(yield* Effect.flip(service.configureAuto(saved.revision, true))).toBe("request-failed")
    unavailable = false
    const { profile } = yield* service.configureAuto(saved.revision, true)
    expect(profile.autoModels).toEqual({ low: "first" })
    expect(queried).toEqual(["first", "first", "first", "second", "second"])
  }).pipe(Effect.provide(layer)))
})

test("interrupting setup aborts the paid probe and leaves the saved profile intact", async () => {
  const started = Promise.withResolvers<AbortSignal>()

  const { layer } = fixture(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "team-coder" }] })

    if (!init.signal) throw new Error("Missing cancellation signal")
    started.resolve(init.signal)

    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true })
    })
  }, () => undefined)

  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    const fiber = yield* Effect.forkChild(service.configureAuto(saved.revision, true))
    const signal = yield* Effect.promise(() => started.promise)
    yield* Fiber.interrupt(fiber)
    expect(signal.aborted).toBe(true)
    expect(yield* service.read()).toEqual(saved)
  }).pipe(Effect.provide(layer)))
})

test("configureAuto leaves the stored profile intact without a policy", async () => {
  const local = fixture(async () => Response.json({ data: [{ id: "vendor/manual" }] }), () => undefined)
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    expect(yield* service.configureAuto(saved.revision)).toEqual({
      profile: saved, models: [{ id: "vendor/manual" }], catalogSequence: 1,
    })
    expect(yield* service.read()).toEqual(saved)
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("keeps the approved snapshot when a policy is missing and clears it on explicit revocation", async () => {
  let policy = policies.get(custom.baseUrl)

  const local = fixture(async () => Response.json({ data: [{
    id: "fixture/verified-standard",
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    supported_parameters: ["tools"],
  }] }), () => policy)

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    const { profile } = yield* service.configureAuto(saved.revision)
    expect(profile.autoModels).toEqual({ standard: "fixture/verified-standard" })
    policy = undefined
    expect((yield* service.configureAuto(profile.revision)).profile).toEqual(profile)
    policy = { version: "revoked", classes: { low: [], standard: [], high: [] } }
    const updated = (yield* service.configureAuto(profile.revision)).profile
    expect(updated.revision).not.toBe(profile.revision)
    expect(updated.autoModels).toBeUndefined()
    expect(updated.modelIds).toBeUndefined()
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test.each([undefined, "manual"] as const)("automatic updates retain the $0 manual draft on the same connection", async (assignmentMode) => {
  const resolvedId = "fixture/standard"

  const local = fixture(async () => Response.json({
    data: [{
      id: resolvedId,
      type: "chat",
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      top_provider: { capabilities: { tools: { status: "supported" } } },
    }],
  }))

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service

    const draft = {
      modelId: "manual/decision",
      modelIds: ["manual/worker"],
      autoModels: { standard: "manual/decision" },
      autoWorkerModels: { standard: "manual/worker" },
    }

    const connection = { ...polza, ...draft }
    const manual = yield* service.save(assignmentMode ? { ...connection, assignmentMode } : connection)
    const input = { ...polza, assignmentMode: "automatic", key: null } as const
    const automatic = yield* service.save({ ...input, expectedRevision: manual.revision })
    expect(automatic.autoModels).toBeUndefined()
    expect(automatic.manualDraft).toEqual(draft)
    const configured = (yield* service.configureAuto(automatic.revision)).profile
    expect(configured.manualDraft).toEqual(draft)
    expect(configured.autoModels).toEqual({ standard: resolvedId })

    const renamed = yield* service.save({ ...input, name: "Renamed", expectedRevision: configured.revision })
    expect(renamed).toMatchObject({
      modelIds: [resolvedId],
      autoModels: { standard: resolvedId },
      policyVersion: configured.policyVersion,
      manualDraft: draft,
    })
    const rotated = yield* service.save({ ...input, key: "rotated-fixture-key", expectedRevision: renamed.revision })
    expect(rotated.manualDraft).toEqual(draft)
    expect(rotated.autoModels).toBeUndefined()
    expect(rotated.modelIds).toBeUndefined()
    expect(rotated.policyVersion).toBeUndefined()

    const nextEndpoint = yield* service.save({ ...input, ...custom, assignmentMode: "automatic", expectedRevision: rotated.revision })
    expect(nextEndpoint.manualDraft).toBeUndefined()
    expect(nextEndpoint.autoModels).toBeUndefined()
    expect(nextEndpoint.policyVersion).toBeUndefined()
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("switching to manual uses the submitted assignments instead of the earlier draft", async () => {
  const local = fixture()
  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const first = yield* service.save({ ...polza, modelId: "manual/earlier" })

    const automatic = yield* service.save({
      ...polza,
      assignmentMode: "automatic",
      key: null,
      expectedRevision: first.revision,
    })

    const manual = yield* service.save({
      ...polza,
      assignmentMode: "manual",
      key: null,
      expectedRevision: automatic.revision,
      modelId: "manual/new",
      autoModels: { standard: "manual/new" },
    })

    expect(manual.manualDraft).toBeUndefined()
    expect(manual.modelId).toBe("manual/new")
    expect(manual.autoModels).toEqual({ standard: "manual/new" })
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
    expect((yield* service.catalog(saved.revision)).models).toEqual([{ id: "vendor/chat" }])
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
  { input: openrouter, error: "storage-unavailable" },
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

test("loads a mixed catalog without losing valid IDs or trusting malformed entries", async () => {
  const local = fixture(async () => Response.json({
    data: [null, { id: 8 }, {}, { id: "fixture/one" }, { id: "not valid" }, { id: "fixture/two" }],
  }))

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save(custom)
    expect((yield* service.catalog(saved.revision)).models).toEqual([{ id: "fixture/one" }, { id: "fixture/two" }])
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("manual loopback remains usable without a catalog or credential and never inherits an external bearer", async () => {
  const requests: string[] = []
  const baseUrl = "http://127.0.0.1:1234/v1"
  const id = "fixture/local"

  const local = fixture(async (url, init) => {
    requests.push(url)
    expect(new Headers(init.headers).has("authorization")).toBe(false)
    expect(init.redirect).toBe("error")

    if (url.endsWith("/models")) return new Response(null, { status: 404 })
    expect(JSON.parse(String(init.body)).model).toBe(id)

    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] })
  })

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const remote = yield* service.save(custom)
    const saved = yield* service.save({ ...custom, baseUrl, key: null, modelId: id, expectedRevision: remote.revision })
    expect(saved.hasKey).toBe(false)
    expect(yield* service.read()).toEqual(saved)
    expect(yield* Effect.flip(service.catalog(saved.revision))).toBeDefined()
    yield* service.probe(saved.revision, id)
    const body = JSON.stringify({ model: id, messages: [{ role: "user", content: "hi" }] })
    const response = yield* service.complete(saved.revision, id, body, new AbortController().signal)
    expect(yield* Effect.promise(() => response.text())).toContain('"ok"')
    expect(yield* Effect.flip(service.save({ ...custom, key: null, expectedRevision: saved.revision }))).toBe("key-required")
    local.retarget(custom.baseUrl)
    expect(yield* Effect.flip(service.probe(saved.revision, id))).toBe("storage-unavailable")
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
  expect(requests).toEqual([baseUrl + "/models", baseUrl + "/chat/completions", baseUrl + "/chat/completions"])
})

test("conflicting duplicate IDs remain available manually but cannot trigger a paid Auto probe", async () => {
  const calls: string[] = []

  const local = fixture(async (_url, init) => {
    calls.push(init.method ?? "")

    return Response.json({ data: [
      { id: "fixture/disputed", top_provider: { capabilities: { tools: { status: "rejected" } } } },
      { id: "fixture/disputed" },
    ] })
  })

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    expect(yield* Effect.flip(service.configureAuto(saved.revision, true))).toBe("calibration-no-match")
    expect(calls).toEqual(["GET"])
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("Auto refuses public-only model changes before repair, reuse or calibration", async () => {
  let calls = 0

  const local = fixture(async () => {
    calls++

    return Response.json({ data: [{ id: "other" }] })
  })

  await Effect.gen(function* () {
    const service = yield* DesktopProvider.Service
    const saved = yield* service.save({ ...custom, assignmentMode: "automatic" })
    local.replaceAssignments({ modelIds: ["approved"], autoModels: { high: "approved" }, policyVersion: "calibration:efforts-v2" })
    const sealed = local.encrypted()
    local.replacePublicAssignments("other")
    expect(yield* Effect.flip(service.read())).toBe("invalid-input")
    expect(yield* Effect.flip(service.configureAuto(saved.revision, true))).toBe("invalid-input")
    expect(local.encrypted()).toEqual(sealed)
    expect(calls).toBe(0)
  }).pipe(Effect.provide(local.layer), Effect.runPromise)
})

test("sends a first Manual message to a local HTTP server without authentication or discovery", async () => {
  const calls: { path: string; auth: boolean; body: string }[] = []

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      calls.push({
        path: new URL(request.url).pathname,
        auth: request.headers.has("authorization"),
        body: await request.text(),
      })

      return Response.json({ choices: [{ message: { role: "assistant", content: "local answer" } }] })
    },
  })

  try {
    const model = "fixture/standalone"
    const body = JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] })
    const local = fixture((url, init) => fetch(url, init))
    await Effect.gen(function* () {
      const service = yield* DesktopProvider.Service

      const saved = yield* service.save({
        ...custom, baseUrl: server.url.origin + "/v1", key: null, assignmentMode: "manual", modelId: model,
      })

      const response = yield* service.complete(saved.revision, model, body, AbortSignal.timeout(5_000))
      expect(yield* Effect.promise(() => response.text())).toContain("local answer")
    }).pipe(Effect.provide(local.layer), Effect.runPromise)
    expect(calls).toEqual([{ path: "/v1/chat/completions", auth: false, body }])
  } finally {
    await server.stop(true)
  }
})
