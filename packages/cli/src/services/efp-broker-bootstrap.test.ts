import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { Effect, Exit, Fiber, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { readEfpBrokerBootstrap } from "./efp-broker-bootstrap"

const url = "http://127.0.0.1:49157"
const token = "A".repeat(43)
const revision = "5c71e58b-a01e-4e02-9d51-d055759cf507"
const modelId = "fixture/chat"
const frame = JSON.stringify({ url, token, revision, modelId }) + "\n"

test("reads a fragmented Desktop capability and leaves the ownership pipe open", async () => {
  const input = new PassThrough()
  const reading = Effect.runPromise(readEfpBrokerBootstrap(input))
  input.write(frame.slice(0, 20))
  input.write(frame.slice(20))

  const result = await reading
  expect(result.url).toBe(url)
  expect(result.revision).toBe(revision)
  expect(result.modelId).toBe(modelId)
  expect(result.autoWorkerModels).toBeUndefined()
  expect(result.autoReviewModels).toBeUndefined()
  expect(Redacted.value(result.token)).toBe(token)
  expect(String(result.token)).not.toContain(token)
  expect(input.listenerCount("data")).toBe(0)
  expect(input.destroyed).toBe(false)
  expect(input.readableEnded).toBe(false)
  input.destroy()
})

test.each([
  JSON.stringify({ url: "http://localhost:49157", token, revision, modelId }) + "\n",
  JSON.stringify({ url: url + "/v1", token, revision, modelId }) + "\n",
  JSON.stringify({ url: "http://127.0.0.1:99999", token, revision, modelId }) + "\n",
  JSON.stringify({ url, token: token.slice(1), revision, modelId }) + "\n",
  JSON.stringify({ url, token, revision, modelId, endpoint: "unexpected" }) + "\n",
  JSON.stringify({ url, token, revision: "11", modelId }) + "\n",
  JSON.stringify({ url, token, revision, modelId: " " }) + "\n",
  JSON.stringify({ url, token, revision, modelId: "x".repeat(257) }) + "\n",
  frame + frame,
  "X".repeat(40 * 1024 + 1),
  JSON.stringify({ url, token, revision, modelId, autoModels: { standard: "unapproved" } }) + "\n",
  JSON.stringify({ url, token, revision, modelId: "efp-auto:standard" }) + "\n",
  JSON.stringify({ url, token, revision, modelId, autoModels: { turbo: modelId } }) + "\n",
  JSON.stringify({ url, token, revision, modelId, autoWorkerModels: { standard: modelId } }) + "\n",
  JSON.stringify({
    url,
    token,
    revision,
    modelId,
    autoModels: { low: modelId },
    autoWorkerModels: { standard: modelId },
  }) + "\n",
  JSON.stringify({
    url,
    token,
    revision,
    modelId,
    autoModels: { standard: modelId },
    autoWorkerModels: { standard: "unapproved" },
  }) + "\n",
  JSON.stringify({
    url,
    token,
    revision,
    modelId,
    autoModels: { standard: modelId },
    autoReviewModels: { standard: "unapproved" },
  }) + "\n",
  JSON.stringify({ url, token, revision, modelId, modelIds: [modelId] }) + "\n",
  JSON.stringify({
    url,
    token,
    revision,
    modelId,
    modelIds: Array.from({ length: 64 }, (_, index) => "vendor/" + index),
  }) + "\n",
  JSON.stringify({ url, token, revision, modelId, modelIds: ["vendor/a", "vendor/a"] }) + "\n",
])("rejects malformed, oversized or non-loopback bootstrap frames", async (message) => {
  const input = new PassThrough()
  const failed = Effect.runPromise(Effect.flip(readEfpBrokerBootstrap(input)))
  input.write(message)
  const error = await failed
  expect(error.reason).toBe("invalid")
  expect(String(error)).not.toContain(token)
  expect(input.listenerCount("data")).toBe(0)
  input.destroy()
})

test("admits a maximally escaped frame with up to 63 additional models", async () => {
  const input = new PassThrough()
  const reading = Effect.runPromise(readEfpBrokerBootstrap(input))
  const escaped = "\\".repeat(254)
  const modelIds = Array.from({ length: 63 }, (_, index) => escaped + String(index).padStart(2, "0"))
  const primary = escaped + "ZZ"
  const autoModels = { low: modelIds[0], standard: primary, high: modelIds[14] }
  const autoWorkerModels = { low: modelIds[1], standard: modelIds[2], high: modelIds[3] }
  const autoReviewModels = { low: modelIds[60], standard: modelIds[61], high: modelIds[62] }
  const payload =
    JSON.stringify({
      url,
      token,
      revision,
      modelId: primary,
      modelIds,
      autoModels,
      autoWorkerModels,
      autoReviewModels,
    }) + "\n"
  input.write(payload)
  const result = await reading
  expect(result.modelId).toBe(primary)
  expect(result.modelIds).toEqual(modelIds)
  expect(result.autoModels).toEqual(autoModels)
  expect(result.autoWorkerModels).toEqual(autoWorkerModels)
  expect(result.autoReviewModels).toEqual(autoReviewModels)
  input.destroy()
})

test("reports EOF before a complete frame without leaking its contents", async () => {
  const input = new PassThrough()
  const failed = Effect.runPromise(Effect.flip(readEfpBrokerBootstrap(input)))
  input.end(frame.slice(0, -1))
  expect((await failed).reason).toBe("unavailable")
  expect(input.listenerCount("data")).toBe(0)
})

test("cancellation releases the bootstrap reader without closing the ownership pipe", async () => {
  const input = new PassThrough()
  await Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(readEfpBrokerBootstrap(input), { startImmediately: true })
      expect(input.listenerCount("data")).toBe(1)
      yield* Fiber.interrupt(reading)
      expect(Exit.isFailure(yield* Fiber.await(reading))).toBe(true)
      expect(input.listenerCount("data")).toBe(0)
      expect(input.destroyed).toBe(false)
    }),
  )
  input.destroy()
})

test("an idle bootstrap pipe times out and releases its listeners", async () => {
  const input = new PassThrough()
  await Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Effect.forkChild(Effect.flip(readEfpBrokerBootstrap(input)), { startImmediately: true })
      yield* TestClock.adjust("5 seconds")
      expect((yield* Fiber.join(reading)).reason).toBe("timeout")
      expect(input.listenerCount("data")).toBe(0)
      expect(input.destroyed).toBe(false)
    }).pipe(Effect.provide(TestClock.layer())),
  )
  input.destroy()
})
