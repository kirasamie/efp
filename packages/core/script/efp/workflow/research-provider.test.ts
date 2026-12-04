import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Redacted, Result } from "effect"
import { readProviderTextConfig, readProviderTextConnection } from "./provider-text"
import { researchProviderId, researchProviderLayer, ResearchProviderOutput } from "./research-provider"
import { ResearchRoles } from "./research-roles"

const env = {
  AI_API_PROVIDER: "Custom API",
  AI_API_BASE_URL: "https://api.example.test/v1",
  AI_API_KEY: "research-fixture-only",
  AI_API_REASONING_FORMAT: "nested",
}
const connection = readProviderTextConnection(env)
if (!connection) throw Error("Missing test connection")
const model = { providerId: "custom api", modelId: "fixture/decision" }
const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }

test("resolves the connection without a probe model and keys identity to the endpoint", () => {
  expect(readProviderTextConfig(env)).toBeUndefined()
  expect(connection.endpoint).toBe("https://api.example.test/v1/chat/completions")
  expect(researchProviderId(connection)).toMatch(/^[a-f0-9]{64}$/)
  expect(researchProviderId({ ...connection, key: Redacted.make("replacement-fixture-key") })).toBe(
    researchProviderId(connection),
  )
  expect(researchProviderId({ ...connection, endpoint: "https://other.invalid" })).not.toBe(
    researchProviderId(connection),
  )
  expect(researchProviderId({ ...connection, reasoningFormat: "flat" })).not.toBe(researchProviderId(connection))
  expect(researchProviderId({ ...connection, reasoningFormat: "none" })).toBe(
    researchProviderId({ ...connection, reasoningFormat: undefined }),
  )
})

test("passes through a safe, precise role error when explicit reasoning cannot be encoded", async () => {
  const layer = researchProviderLayer({ ...connection, reasoningFormat: "none" }, {
    fetch: async () => {
      throw new Error("unexpected fetch")
    },
  })
  const result = await Effect.flatMap(ResearchRoles, (roles) => roles.decide({ model, task: "test", reasoning: "high" })).pipe(
    Effect.provide(layer),
    Effect.result,
    Effect.runPromise,
  )
  expect(Result.isFailure(result) && result.failure.code).toBe("provider-reasoning-unsupported")
})

test("calls the exact models with trusted instructions and reports measured usage without sources", async () => {
  let requests = 0
  const layer = researchProviderLayer(connection, {
    fetch: async (url, init) => {
      expect(url).toBe(connection.endpoint)
      expect(init?.redirect).toBe("error")
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + env.AI_API_KEY)
      requests++
      const decision = requests === 1
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: decision ? model.modelId : "fixture/researcher",
        reasoning: { effort: "medium" },
        max_completion_tokens: decision ? 256 : 384,
        messages: [
          { role: "system", content: expect.any(String) },
          { role: "user", content: decision ? "task" : "brief" },
        ],
        stream: false,
      })
      const text = decision ? '{"kind":"proceed","brief":"brief"}' : "Preliminary answer"
      return Response.json({ choices: [{ message: { content: text } }], usage })
    },
  })
  await Effect.gen(function* () {
    const roles = yield* ResearchRoles
    const tokens = { inputTokens: 11, outputTokens: 7, totalTokens: 18 }
    expect(yield* roles.decide({ model, task: "task", reasoning: "medium" })).toEqual(
      new ResearchProviderOutput({ kind: "proceed", brief: "brief" }, tokens),
    )
    expect(
      yield* roles.research({
        model: { ...model, modelId: "fixture/researcher" },
        brief: "brief",
        reasoning: "medium",
      }),
    ).toEqual(new ResearchProviderOutput({ summary: "Preliminary answer", evidence: [] }, tokens))
  }).pipe(Effect.provide(layer), Effect.runPromise)
  expect(requests).toBe(2)
})

test("blocks another provider and maps upstream limits without returning its response body", async () => {
  let requests = 0
  const layer = researchProviderLayer(connection, {
    fetch: async () => {
      requests++
      return new Response("private response", { status: 429 })
    },
  })
  await Effect.gen(function* () {
    const roles = yield* ResearchRoles
    const mismatch = yield* roles.decide({ model: { ...model, providerId: "other" }, task: "task" }).pipe(Effect.result)
    expect(Result.isFailure(mismatch) && mismatch.failure.code).toBe("provider-unavailable")
    expect(requests).toBe(0)
    const limited = yield* roles.research({ model, brief: "brief" }).pipe(Effect.result)
    expect(Result.isFailure(limited) && limited.failure.code).toBe("provider-rate-limit")
    expect(JSON.stringify(limited)).not.toContain("private response")
  }).pipe(Effect.provide(layer), Effect.runPromise)
  expect(requests).toBe(1)
})

test("rejects malformed or escaped credential-bearing JSON while retaining observed usage", async () => {
  for (const content of [
    '{"unexpected":"shape"}',
    String.raw`{"kind":"proceed","brief":"research\u002dfixture-only"}`,
  ]) {
    const layer = researchProviderLayer(connection, {
      fetch: async () => Response.json({ choices: [{ message: { content } }], usage }),
    })
    const result = await Effect.flatMap(ResearchRoles, (roles) => roles.decide({ model, task: "task" })).pipe(
      Effect.provide(layer),
      Effect.runPromise,
    )
    expect(result).toEqual(new ResearchProviderOutput(undefined, { inputTokens: 11, outputTokens: 7, totalTokens: 18 }))
  }
})

test("interrupts a role and aborts its upstream request", async () => {
  const started = Effect.runSync(Deferred.make<AbortSignal>())
  const layer = researchProviderLayer(connection, {
    fetch: async (_url, init) => {
      if (!init?.signal) throw Error("Missing request signal")
      const signal = init.signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        Effect.runSync(Deferred.succeed(started, signal))
      })
    },
  })
  await Effect.gen(function* () {
    const roles = yield* ResearchRoles
    const fiber = yield* roles.research({ model, brief: "brief" }).pipe(Effect.forkScoped)
    const signal = yield* Deferred.await(started)
    yield* Fiber.interrupt(fiber)
    expect(signal.aborted).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
})
