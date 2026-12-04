import { expect, test } from "bun:test"
import { Effect, Fiber, Redacted, Result } from "effect"
import { it } from "../../../test/lib/effect"
import { ProviderText, providerTextLayer, readProviderTextConfig, type ProviderTextError } from "./provider-text"

const env = {
  AI_API_PROVIDER: "Custom API",
  AI_API_BASE_URL: "https://api.example.test/v1",
  AI_API_KEY: "test-key",
  AI_MODEL_ID: "test/model",
}
const config = readProviderTextConfig(env)
const completion = { choices: [{ message: { content: "Hello" } }] }
const generate = Effect.flatMap(ProviderText, (provider) => provider.generate("Say hello"))

/** Verifies that a failure contains only the expected safe code. */
const expectCode = (result: Result.Result<unknown, ProviderTextError>, code: ProviderTextError["code"]) => {
  expect(Result.isFailure(result) && result.failure.code).toBe(code)
}

test("reads explicit server configuration and redacts the key", () => {
  expect(config?.provider).toBe("custom api")
  expect(config?.endpoint).toBe("https://api.example.test/v1/chat/completions")
  expect(Redacted.isRedacted(config?.key)).toBe(true)
  expect(JSON.stringify(config)).not.toContain(env.AI_API_KEY)
  expect(readProviderTextConfig({ ...env, AI_API_PROVIDER: undefined })).toBeUndefined()
  expect(readProviderTextConfig({ ...env, AI_API_BASE_URL: undefined })).toBeUndefined()
  expect(readProviderTextConfig({ ...env, AI_API_REASONING_FORMAT: "unknown" })).toBeUndefined()
  expect(readProviderTextConfig({ ...env, AI_API_BASE_URL: "http://api.example.test/v1" })).toBeUndefined()
  expect(readProviderTextConfig({ ...env, AI_API_BASE_URL: "https://user:pass@api.example.test/v1" })).toBeUndefined()
  expect(
    readProviderTextConfig({ ...env, AI_API_PROVIDER: "other", AI_API_BASE_URL: "https://api.example.test/v1/" })
      ?.endpoint,
  ).toBe("https://api.example.test/v1/chat/completions")
})

it.effect(
  "posts one request and preserves zero token counts",
  Effect.gen(function* () {
    let calls = 0
    const layer = providerTextLayer(config, {
      fetch: async (url, init) => {
        calls += 1
        expect(url).toBe("https://api.example.test/v1/chat/completions")
        expect(init?.method).toBe("POST")
        expect(init?.redirect).toBe("error")
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key")
        expect(init?.body).toBe(
          JSON.stringify({
            model: env.AI_MODEL_ID,
            messages: [{ role: "user", content: "Say hello" }],
            max_tokens: 64,
            stream: false,
          }),
        )
        return Response.json({ ...completion, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
      },
    })
    expect(yield* generate.pipe(Effect.provide(layer))).toEqual({
      text: "Hello",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    })
    expect(calls).toBe(1)
  }),
)

it.effect(
  "encodes reasoning only in the configured protocol format",
  Effect.gen(function* () {
    for (const [format, fields] of [
      ["flat", { reasoning_effort: "medium" }],
      ["nested", { reasoning: { effort: "medium" } }],
    ] as const) {
      const layer = providerTextLayer(readProviderTextConfig({ ...env, AI_API_REASONING_FORMAT: format }), {
        fetch: async (_url, init) => {
          expect(JSON.parse(String(init?.body))).toEqual({
            model: env.AI_MODEL_ID,
            messages: [{ role: "user", content: "Say hello" }],
            max_tokens: 64,
            ...fields,
            stream: false,
          })
          return Response.json(completion)
        },
      })
      yield* Effect.flatMap(ProviderText, (provider) => provider.generate("Say hello", { reasoning: "medium" })).pipe(
        Effect.provide(layer),
      )
    }
  }),
)

it.effect(
  "rejects explicitly requested reasoning before a network call when encoding is disabled",
  Effect.gen(function* () {
    for (const format of [undefined, "none"] as const) {
      const layer = providerTextLayer(readProviderTextConfig({ ...env, AI_API_REASONING_FORMAT: format }), {
        fetch: async () => {
          throw new Error("unexpected fetch")
        },
      })
      const result = yield* Effect.flatMap(ProviderText, (provider) => provider.generate("Say hello", { reasoning: "medium" })).pipe(
        Effect.provide(layer),
        Effect.result,
      )
      expectCode(result, "provider-reasoning-unsupported")
    }
  }),
)

it.effect(
  "maps missing or null token counts to null",
  Effect.gen(function* () {
    for (const response of [completion, { ...completion, usage: null }]) {
      const layer = providerTextLayer(config, { fetch: async () => Response.json(response) })
      expect(yield* generate.pipe(Effect.provide(layer))).toEqual({ text: "Hello", usage: null })
    }
  }),
)

it.effect(
  "fails without contacting any provider when unconfigured",
  Effect.gen(function* () {
    const layer = providerTextLayer(undefined, {
      fetch: async () => {
        throw new Error("unexpected fetch")
      },
    })
    expectCode(yield* generate.pipe(Effect.provide(layer), Effect.result), "provider-unconfigured")
  }),
)

it.effect(
  "classifies HTTP failures without returning upstream error text or retrying",
  Effect.gen(function* () {
    const codes = [
      [401, "provider-auth"],
      [403, "provider-auth"],
      [429, "provider-rate-limit"],
      [503, "provider-unavailable"],
    ] as const
    for (const [status, code] of codes) {
      let calls = 0
      const layer = providerTextLayer(config, {
        fetch: async () => {
          calls += 1
          return new Response("upstream-private-details", { status })
        },
      })
      const result = yield* generate.pipe(Effect.provide(layer), Effect.result)
      expectCode(result, code)
      expect(JSON.stringify(result)).not.toContain("upstream-private-details")
      expect(calls).toBe(1)
    }
  }),
)

it.effect(
  "rejects malformed or empty successful responses",
  Effect.gen(function* () {
    const invalid = [
      "not-json",
      JSON.stringify({ choices: [] }),
      JSON.stringify({ ...completion, usage: { total_tokens: -1 } }),
    ]
    for (const body of invalid) {
      const layer = providerTextLayer(config, { fetch: async () => new Response(body) })
      expectCode(yield* generate.pipe(Effect.provide(layer), Effect.result), "provider-invalid-response")
    }
  }),
)

it.effect(
  "cancels a response that exceeds the completion body limit",
  Effect.gen(function* () {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64 * 1024 + 1))
      },
      cancel() {
        cancelled = true
      },
    })
    const layer = providerTextLayer(config, { fetch: async () => new Response(body) })
    expectCode(yield* generate.pipe(Effect.provide(layer), Effect.result), "provider-invalid-response")
    expect(cancelled).toBe(true)
  }),
)

it.live(
  "times out and aborts even after response headers arrive",
  Effect.gen(function* () {
    let signal: AbortSignal | null | undefined
    const layer = providerTextLayer(config, {
      timeout: "25 millis",
      fetch: async (_url, init) => {
        signal = init?.signal
        return new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener("abort", () => controller.error(new Error("request aborted")), { once: true })
            },
          }),
        )
      },
    })
    expectCode(yield* generate.pipe(Effect.provide(layer), Effect.result), "provider-timeout")
    expect(signal?.aborted).toBe(true)
  }),
)

it.effect(
  "interrupting the caller aborts the pending provider request",
  Effect.gen(function* () {
    const started = Promise.withResolvers<AbortSignal | null | undefined>()
    const layer = providerTextLayer(config, {
      fetch: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true })
          started.resolve(init?.signal)
        }),
    })
    const fiber = yield* generate.pipe(Effect.provide(layer), Effect.forkChild)
    const signal = yield* Effect.promise(() => started.promise)
    yield* Fiber.interrupt(fiber)
    expect(signal?.aborted).toBe(true)
  }),
)
