import { expect } from "bun:test"
import { Effect, Redacted } from "effect"
import { it } from "../../../test/lib/effect"
import { readCodeConnections } from "./code-connections"
import { resolveCodeRoute, savedRoute } from "./code-provider"
import { readProviderTextConfig } from "./provider-text"
import { routingServiceLayer } from "./routing-service"

it.effect(
  "pins each server role separately even when model and provider IDs coincide",
  Effect.gen(function* () {
    const env = {
      AI_API_PROVIDER: "decision", AI_MODEL_ID: "shared/model",
      AI_API_BASE_URL: "https://decision.example.test/v1", AI_API_KEY: "synthetic-base",
      EFP_DEVELOPER_AI_API_PROVIDER: "shared", EFP_DEVELOPER_AI_MODEL_ID: "shared/model",
      EFP_DEVELOPER_AI_API_BASE_URL: "https://developer.example.test/v1", EFP_DEVELOPER_AI_API_KEY: "synthetic-dev",
      EFP_DEVELOPER_AI_API_CURRENCY: "usd",
      EFP_REVIEWER_AI_API_PROVIDER: "shared", EFP_REVIEWER_AI_MODEL_ID: "shared/model",
      EFP_REVIEWER_AI_API_BASE_URL: "https://reviewer.example.test/v1", EFP_REVIEWER_AI_API_KEY: "synthetic-review",
    }
    const source = readProviderTextConfig(env)
    const connections = readCodeConnections(env)
    if (!source || !connections?.developer || !connections.reviewer) throw new Error("Missing role configuration")
    expect(connections.developer.currency).toBe("USD")
    expect(connections.developer.endpoint).toBe("https://developer.example.test/v1/chat/completions")
    expect(connections.reviewer.endpoint).toBe("https://reviewer.example.test/v1/chat/completions")
    expect(Redacted.value(connections.developer.key)).toBe(env.EFP_DEVELOPER_AI_API_KEY)
    expect(Redacted.value(connections.reviewer.key)).toBe(env.EFP_REVIEWER_AI_API_KEY)
    let requests = 0
    const transport = { fetch: async () => { requests++; return new Response(null, { status: 403 }) } }
    const resolve = (manual?: string) => resolveCodeRoute("Edit a file", source, undefined, transport,
      [{ id: "local/manual", label: "Manual" }], manual ? { developer: manual } : {}, "standard", connections)
      .pipe(Effect.provide(routingServiceLayer()))
    const result = yield* resolve()
    if (!result) throw new Error("Missing pinned route")
    expect(result.route.roleProviders).toEqual({ decision: "decision", developer: "shared", reviewer: "shared" })
    const receipt = { status: "paused" as const, changedPaths: [], ...result.route }
    expect(JSON.stringify(receipt)).not.toContain("synthetic-")
    expect(JSON.stringify(receipt)).not.toContain(".example.test")
    const restore = (developer = connections.developer) => savedRoute(source, receipt, [], { ...connections, developer })
    expect(restore({ ...connections.developer, key: Redacted.make("rotated") })).toBeDefined()
    expect(restore({ ...connections.developer, endpoint: connections.reviewer.endpoint })).toBeUndefined()
    expect(restore({ ...connections.developer, responseFormat: "json_object" })).toBeUndefined()
    expect(restore({ ...connections.developer, model: "another/model" })).toBeUndefined()
    expect(savedRoute(source, receipt, [])).toBeUndefined()
    expect(yield* resolve("local/manual")).toBeUndefined()
    expect(() => readCodeConnections({ ...env, EFP_REVIEWER_AI_API_KEY: undefined })).toThrow()
    expect(() => readCodeConnections({ ...env, EFP_DEVELOPER_AI_API_BASE_URL: "http://insecure.example.test" })).toThrow()
    expect(() => readCodeConnections({ ...env, EFP_REVIEWER_AI_MODEL_ID: env.EFP_DEVELOPER_AI_API_KEY })).toThrow()
    expect(requests).toBe(0)
  }),
)
