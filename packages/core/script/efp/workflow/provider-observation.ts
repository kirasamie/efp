import type { WorkflowProviderAttempt } from "@opencode/schema/efp-workflow"
import { ConfigProvider, Context, Effect, Exit, Layer, Option, Redacted, References } from "effect"
import { FetchHttpClient } from "effect/http"
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability"
import { Buffer } from "node:buffer"

/** Server-owned settings for the optional Langfuse trace sink. */
export interface ProviderObservationConfig {
  readonly endpoint: string
  readonly publicKey: Redacted.Redacted<string>
  readonly secretKey: Redacted.Redacted<string>
  readonly environment: string
}

/** Enqueues a completed provider attempt for best-effort export. */
export class ProviderObservation extends Context.Service<
  ProviderObservation,
  {
    /** Records only the safe attempt metadata and its workflow run identifier. */
    readonly record: (
      attempt: WorkflowProviderAttempt,
      runId: string,
      role?: "decision" | "researcher",
    ) => Effect.Effect<void>
  }
>()("EFP/ProviderObservation") {}

/** Enables the sink only when the server has a valid Langfuse URL and both project keys. */
export function readProviderObservationConfig(
  env: Readonly<Record<string, string | undefined>>,
): ProviderObservationConfig | undefined {
  const baseUrl = env.EFP_LANGFUSE_BASE_URL?.trim()
  const publicKey = env.EFP_LANGFUSE_PUBLIC_KEY?.trim()
  const secretKey = env.EFP_LANGFUSE_SECRET_KEY?.trim()
  const environment = env.EFP_LANGFUSE_ENVIRONMENT?.trim() || "local"
  if (!baseUrl || !publicKey || !secretKey || !/^(?!langfuse)[a-z0-9_-]{1,40}$/.test(environment)) return

  const endpoint = URL.parse(baseUrl)
  if (!endpoint || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return
  const loopbackHttp = endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname)
  if (endpoint.protocol !== "https:" && !loopbackHttp) return

  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/api/public/otel/v1/traces`
  return {
    endpoint: endpoint.href,
    publicKey: Redacted.make(publicKey),
    secretKey: Redacted.make(secretKey),
    environment,
  }
}

/** Scopes an isolated OTLP exporter to the workflow service and defaults to a no-op. */
export function providerObservationLayer(config?: ProviderObservationConfig) {
  if (!config) return Layer.succeed(ProviderObservation, ProviderObservation.of({ record: () => Effect.void }))

  const http = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" })),
  )
  return Layer.effect(
    ProviderObservation,
    Effect.gen(function* () {
      const credential = Buffer.from(
        `${Redacted.value(config.publicKey)}:${Redacted.value(config.secretKey)}`,
      ).toString("base64")
      const tracer = yield* OtlpTracer.make({
        url: config.endpoint,
        headers: { authorization: `Basic ${credential}`, "x-langfuse-ingestion-version": "4" },
        resource: { serviceName: "efp-workflow" },
        maxBatchSize: 64,
        shutdownTimeout: "1 second",
      }).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
        Effect.provideService(References.MinimumLogLevel, "None"),
      )

      return ProviderObservation.of({
        record: (attempt, runId, role) =>
          Effect.sync(() => {
            if (attempt.status === "pending" || attempt.finishedAt === null) return

            const span = tracer.span({
              name: "efp.provider.attempt",
              annotations: Context.empty(),
              parent: Option.none(),
              links: [],
              kind: "client",
              root: true,
              sampled: true,
              startTime: BigInt(attempt.startedAt) * 1_000_000n,
            })
            span.attribute("langfuse.observation.type", "generation")
            span.attribute("langfuse.environment", config.environment)
            span.attribute("langfuse.observation.model.name", attempt.model)
            span.attribute("langfuse.observation.metadata.provider", attempt.provider)
            span.attribute("langfuse.observation.metadata.run_id", runId)
            span.attribute("langfuse.observation.metadata.attempt_id", attempt.attemptId)
            span.attribute("langfuse.observation.metadata.status", attempt.status)
            if (role) span.attribute("langfuse.observation.metadata.role", role)
            if (attempt.failure) {
              span.attribute("langfuse.observation.level", "ERROR")
              span.attribute("langfuse.observation.status_message", attempt.failure)
            }
            if (attempt.usage) {
              span.attribute(
                "langfuse.observation.usage_details",
                JSON.stringify({
                  input: attempt.usage.inputTokens,
                  output: attempt.usage.outputTokens,
                  total: attempt.usage.totalTokens,
                }),
              )
            }
            // Effect turns failed exits into exception events. Langfuse reads the explicit status attributes.
            span.end(BigInt(attempt.finishedAt) * 1_000_000n, Exit.void)
          }).pipe(Effect.ignoreCause),
      })
    }),
  ).pipe(Layer.provide(Layer.mergeAll(http, OtlpExporter.layerFlusher, OtlpSerialization.layerJson)))
}
