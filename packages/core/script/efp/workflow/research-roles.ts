import { Context, Effect, Layer, Schema } from "effect"
import { TextBoundary } from "@opencode/util/text-boundary"
import { isBareResearchRequest } from "./routing-policy"

/** The exact model reference approved by the research coordinator. */
export interface ResearchRoleModel {
  readonly providerId: string
  readonly modelId: string
}

/** Carries the validated Manual reasoning selection into each execution. */
type ResearchRoleOptions = { readonly reasoning?: "low" | "medium" | "high" }

/** Limits errors to codes safe to include in a run report. */
export class ResearchRoleError extends Schema.TaggedError<ResearchRoleError>()("ResearchRoleError", {
  code: Schema.Literals([
    "provider-timeout",
    "provider-rate-limit",
    "provider-reasoning-unsupported",
    "provider-unavailable",
  ]),
}) {}

/** Separates research role calls from orchestration and treats their replies as untrusted. */
export class ResearchRoles extends Context.Service<
  ResearchRoles,
  {
    /** Chooses whether the submitted task needs a topic or can proceed. */
    readonly decide: (
      input: ResearchRoleOptions & {
        readonly model: ResearchRoleModel
        readonly task: string
      },
    ) => Effect.Effect<unknown, ResearchRoleError>
    /** Produces a research reply for the coordinator to decode and verify. */
    readonly research: (
      input: ResearchRoleOptions & {
        readonly model: ResearchRoleModel
        readonly brief: string
      },
    ) => Effect.Effect<unknown, ResearchRoleError>
  }
>()("EFP/ResearchRoles") {}

/** Provides deterministic research roles without consulting a provider, files or tools. */
export const researchFixtureLayer = Layer.succeed(
  ResearchRoles,
  ResearchRoles.of({
    decide: ({ task }) => {
      return Effect.succeed(
        isBareResearchRequest(task)
          ? { kind: "needs-input", question: "Какую тему нужно исследовать?" }
          : { kind: "proceed", brief: TextBoundary.head(task.trim(), 1000) },
      )
    },
    research: () =>
      Effect.succeed({
        summary: "Демонстрационный результат на тестовых данных. Внешние источники не проверялись.",
        evidence: [
          { sourceId: "fixture.research-example", excerpt: "Тестовый пример для проверки оркестрации исследования." },
        ],
      }),
  }),
)
