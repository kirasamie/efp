import { expect, test } from "bun:test"
import { Effect, Redacted } from "effect"
import type { ProviderSave } from "@opencode/schema/efp-desktop-provider"
import { makePool, type RoutingStore } from "./pool"
import { DesktopProvider, type ProviderRecord } from "./service"

const primary: ProviderSave = {
  kind: "custom", name: "Alpha", baseUrl: "https://a.example.test/v1",
  modelId: "shared", key: "first-fixture", expectedRevision: null,
  assignmentMode: "manual", autoModels: { high: "shared" },
}
const second: ProviderSave = {
  ...primary, name: "Beta", baseUrl: "https://b.example.test/v1", key: "second-fixture",
  autoModels: { standard: "shared", high: "shared" },
}

/** Exercise the real credential envelope, with only vault storage and provider I/O substituted. */
function fixture() {
  const calls: string[] = []
  let routes: Redacted.Redacted<string> | null = null
  const store: RoutingStore = {
    read: () => Effect.sync(() => routes),
    write: data => Effect.sync(() => { routes = data }),
  }
  const slots = [primary, second].map((config) => {
    let record: ProviderRecord | null = null
    return DesktopProvider.make.pipe(Effect.provideService(DesktopProvider.Dependencies, {
      read: () => Effect.sync(() => record),
      write: data => Effect.sync(() => { record = data }),
      encrypt: secret => Effect.succeed(new TextEncoder().encode(Redacted.value(secret))),
      decrypt: data => Effect.succeed(Redacted.make(new TextDecoder().decode(data))),
      fetch: async (url, init) => {
        expect(url).toBe(config.baseUrl + "/chat/completions")
        expect(new Headers(init.headers).get("authorization") === "Bearer " + config.key).toBe(true)
        expect(JSON.parse(String(init.body)).model).toBe("shared")
        calls.push(config.name)
        return Response.json({ choices: [] })
      },
    }))
  })
  return { calls, open: Effect.all(slots).pipe(Effect.flatMap(services => makePool(services, store))) }
}

test("same physical ID on two APIs keeps independent keys, roles and revisions after restart", async () => {
  const local = fixture()
  await Effect.gen(function* () {
    const pool = yield* local.open
    const a = yield* pool.save(primary)
    expect((yield* pool.read())?.revision).toBe(a.revision)
    yield* pool.save(second)
    if (!pool.directory || !pool.saveRouting) throw Error("missing provider directory")
    const directory = yield* pool.directory()
    expect(directory.profiles).toHaveLength(2)
    const [one, two] = directory.models.map(item => item.id)
    expect(one).not.toBe(two)
    const input = {
      expectedRevision: directory.revision,
      routing: { decision: { high: one }, worker: { high: two }, review: { high: two } },
    }
    const saved = yield* pool.saveRouting(input)
    expect(yield* Effect.flip(pool.saveRouting(input))).toBe("stale-profile")
    const restored = yield* local.open
    const active = yield* restored.read()
    if (!active?.autoModels?.high || !active.autoWorkerModels?.high) throw Error("missing route")
    expect(active.revision).toBe(saved.revision)
    expect(active.autoReviewModels?.high).toBe(active.autoWorkerModels.high)
    expect(active.autoModels.standard).toBe(active.autoWorkerModels.high)
    const call = (id: string, revision = active.revision) =>
      restored.complete(revision, id, JSON.stringify({ model: id, messages: [] }), new AbortController().signal)
    yield* call(active.autoModels.high)
    yield* call(active.autoWorkerModels.high)
    expect(yield* Effect.flip(call(active.autoModels.high, directory.revision))).toBe("stale-profile")
    expect(yield* Effect.flip(call("unknown"))).toBe("invalid-input")
    expect(local.calls).toEqual(["Alpha", "Beta"])

    const edited = yield* restored.save({ ...primary, expectedRevision: a.revision, key: null, modelId: "different", autoModels: {} })
    yield* restored.save({ ...primary, baseUrl: "https://c.example.test/v1", expectedRevision: edited.revision })
    expect((yield* restored.read())?.autoModels?.high).toBeUndefined()
    expect(yield* Effect.flip(call(active.autoModels.high))).toBe("stale-profile")
    expect(local.calls).toHaveLength(2)
  }).pipe(Effect.runPromise)
})
