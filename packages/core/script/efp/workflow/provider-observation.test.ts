import type { WorkflowProviderAttempt } from "@opencode/schema/efp-workflow"
import { expect, test } from "bun:test"
import { ConfigProvider, Effect, Redacted } from "effect"
import type { OtlpTracer } from "effect/observability"
import { ProviderObservation, providerObservationLayer, readProviderObservationConfig } from "./provider-observation"

const environment = {
  EFP_LANGFUSE_BASE_URL: "https://langfuse.example/workspace/",
  EFP_LANGFUSE_PUBLIC_KEY: "test-public",
  EFP_LANGFUSE_SECRET_KEY: "test-secret",
}
const attempt: WorkflowProviderAttempt = {
  attemptId: "attempt-1",
  provider: "polza",
  model: "demo/model",
  status: "succeeded",
  startedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_000_025,
  usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
  failure: null,
}

test("enables Langfuse only for a complete secure setup", () => {
  expect(readProviderObservationConfig({})).toBeUndefined()
  expect(readProviderObservationConfig({ ...environment, EFP_LANGFUSE_SECRET_KEY: "" })).toBeUndefined()
  expect(
    readProviderObservationConfig({ ...environment, EFP_LANGFUSE_BASE_URL: "http://langfuse.example" }),
  ).toBeUndefined()
  expect(
    readProviderObservationConfig({ ...environment, EFP_LANGFUSE_BASE_URL: "https://user:pw@langfuse.example" }),
  ).toBeUndefined()
  expect(
    readProviderObservationConfig({ ...environment, EFP_LANGFUSE_BASE_URL: "https://langfuse.example/?token=private" }),
  ).toBeUndefined()

  for (const host of ["127.0.0.1", "[::1]"]) {
    const config = readProviderObservationConfig({ ...environment, EFP_LANGFUSE_BASE_URL: `http://${host}:14300` })
    expect(config?.endpoint).toBe(`http://${host}:14300/api/public/otel/v1/traces`)
  }
  for (const host of ["localhost", "127.0.0.1.example", "192.168.1.25"]) {
    expect(
      readProviderObservationConfig({ ...environment, EFP_LANGFUSE_BASE_URL: `http://${host}:14300` }),
    ).toBeUndefined()
  }

  const config = readProviderObservationConfig(environment)
  expect(config).toMatchObject({
    endpoint: "https://langfuse.example/workspace/api/public/otel/v1/traces",
    environment: "local",
  })
  expect(Redacted.isRedacted(config?.secretKey)).toBe(true)
  expect(JSON.stringify(config)).not.toContain(environment.EFP_LANGFUSE_SECRET_KEY)
})

test("exports only allowlisted attempt metadata and leaves usage unknown when the provider omits it", async () => {
  const requests: { path: string; auth: string | null; version: string | null; body: OtlpTracer.TraceData }[] = []
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
        version: request.headers.get("x-langfuse-ingestion-version"),
        body: (await request.json()) as OtlpTracer.TraceData,
      })
      return Response.json({})
    },
  })
  try {
    const config = {
      endpoint: new URL("/api/public/otel/v1/traces", collector.url).href,
      publicKey: Redacted.make(environment.EFP_LANGFUSE_PUBLIC_KEY),
      secretKey: Redacted.make(environment.EFP_LANGFUSE_SECRET_KEY),
      environment: "test",
    }
    const privateData = {
      prompt: "private-prompt-marker",
      output: "private-output-marker",
      cause: Error("private-error"),
    }
    await Effect.gen(function* () {
      const observation = yield* ProviderObservation
      yield* observation.record({ ...attempt, status: "pending", finishedAt: null }, "run-1")
      yield* observation.record({ ...attempt, ...privateData }, "run-1")
      yield* observation.record(
        { ...attempt, attemptId: "attempt-2", status: "failed", failure: "provider-timeout", usage: null },
        "run-1",
        "researcher",
      )
    }).pipe(
      Effect.provide(providerObservationLayer(config)),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ OTEL_RESOURCE_ATTRIBUTES: "private=private-otel-attribute" }),
      ),
      Effect.runPromise,
    )

    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      path: "/api/public/otel/v1/traces",
      auth: `Basic ${btoa("test-public:test-secret")}`,
      version: "4",
    })
    const [resource] = requests[0].body.resourceSpans
    expect(resource.resource.attributes).toContainEqual({ key: "service.name", value: { stringValue: "efp-workflow" } })
    const spans = resource.scopeSpans.flatMap((scope) => scope.spans)
    expect(spans).toHaveLength(2)
    expect(spans[0]).toMatchObject({
      name: "efp.provider.attempt",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000025000000",
      events: [],
    })
    const attrs = spans.map((span) =>
      Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue])),
    )
    expect(attrs[0]).toEqual({
      "langfuse.observation.type": "generation",
      "langfuse.environment": "test",
      "langfuse.observation.model.name": "demo/model",
      "langfuse.observation.metadata.provider": "polza",
      "langfuse.observation.metadata.run_id": "run-1",
      "langfuse.observation.metadata.attempt_id": "attempt-1",
      "langfuse.observation.metadata.status": "succeeded",
      "langfuse.observation.usage_details": JSON.stringify({ input: 10, output: 0, total: 10 }),
    })
    expect(attrs[1]).toMatchObject({
      "langfuse.observation.metadata.attempt_id": "attempt-2",
      "langfuse.observation.metadata.status": "failed",
      "langfuse.observation.metadata.role": "researcher",
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": "provider-timeout",
    })
    expect(attrs[1]).not.toHaveProperty("langfuse.observation.usage_details")
    expect(spans[1].events).toEqual([])
    expect(JSON.stringify(requests[0].body)).not.toMatch(/private-|test-secret|test-public/)
  } finally {
    await collector.stop(true)
  }
})

test("does not depend on a collector when disabled or when export fails", async () => {
  const result = (config?: Parameters<typeof providerObservationLayer>[0]) =>
    Effect.gen(function* () {
      const observation = yield* ProviderObservation
      yield* observation.record(attempt, "run-1")
      return "workflow-finished"
    }).pipe(Effect.provide(providerObservationLayer(config)), Effect.runPromise)

  expect(await result()).toBe("workflow-finished")

  const collector = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 401 }) })
  try {
    expect(
      await result({
        endpoint: collector.url.href,
        publicKey: Redacted.make(environment.EFP_LANGFUSE_PUBLIC_KEY),
        secretKey: Redacted.make(environment.EFP_LANGFUSE_SECRET_KEY),
        environment: "test",
      }),
    ).toBe("workflow-finished")
  } finally {
    await collector.stop(true)
  }
})
