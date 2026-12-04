import { ProviderPresets, type ProviderModel, type ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { efpDesktopEfforts, type EfpDesktopAutoModels } from "@opencode/schema/efp-desktop-runtime"

const policyVersion = "desktop-auto-profile-v1"

/**
 * Reviewed baseline hypothesis drawn from OpenAI's public GPT-4.1 benchmarks and the exact Polza catalog cards.
 * https://openai.com/index/gpt-4-1/
 * https://polza.ai/models/openai/gpt-4.1-nano
 * https://polza.ai/models/openai/gpt-4.1-mini
 * https://polza.ai/models/openai/gpt-4.1
 */
const polzaDecision = {
  low: "openai/gpt-4.1-nano",
  standard: "openai/gpt-4.1-mini",
  high: "openai/gpt-4.1",
} as const

/** Limits delegated work to the reviewed model in a lower class. */
const polzaWorker = { low: undefined, standard: polzaDecision.low, high: polzaDecision.standard } as const

/** An exact reviewed ID stays eligible only when all matching catalog rows explicitly support text and tools. */
function admittedModel(models: readonly ProviderModel[], id: string) {
  const matches = models.filter((model) => model.id === id)
  return (
    matches.length > 0 &&
    matches.every(
      (model) =>
        model.type === "chat" &&
        model.inputModalities?.includes("text") &&
        model.outputModalities?.includes("text") &&
        model.capabilities?.tools === "supported",
    )
  )
}

/** Resolves the reviewed profile for the exact saved endpoint, leaving unverified levels and Workers unavailable. */
export function resolveDesktopAutoProfile(
  kind: ProviderProfile["kind"],
  baseUrl: string,
  models: readonly ProviderModel[],
): {
  readonly autoModels: EfpDesktopAutoModels
  readonly autoWorkerModels: EfpDesktopAutoModels
  readonly modelIds: readonly string[]
  readonly policyVersion: string
} {
  if (kind !== "polza" || baseUrl !== ProviderPresets.polza.baseUrl) {
    return { autoModels: {}, autoWorkerModels: {}, modelIds: [], policyVersion }
  }

  const autoModels: Partial<Record<(typeof efpDesktopEfforts)[number], string>> = {}
  const autoWorkerModels: Partial<Record<(typeof efpDesktopEfforts)[number], string>> = {}
  const modelIds = new Set<string>()
  for (const effort of efpDesktopEfforts) {
    const id = polzaDecision[effort]
    if (!admittedModel(models, id)) continue
    autoModels[effort] = id
    modelIds.add(id)
    const worker = polzaWorker[effort]
    if (worker && admittedModel(models, worker)) {
      autoWorkerModels[effort] = worker
      modelIds.add(worker)
    }
  }
  return { autoModels, autoWorkerModels, modelIds: [...modelIds], policyVersion }
}
