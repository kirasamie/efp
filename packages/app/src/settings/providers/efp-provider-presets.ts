import type { ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { efpDesktopEfforts, efpVeniceMedia, type EfpDesktopAutoModels } from "@opencode/schema/efp-desktop-runtime"

const decision = {
  low: "venice-uncensored-1-2",
  standard: "glm-5-3-flash-uncensored",
  high: "deepseek-v4-1-flash-1017-uncensored",
} as const
const worker: EfpDesktopAutoModels = { standard: decision.low, high: decision.standard }

/** Explicit manual assignments only. These IDs must never seed another connection's calibration. */
export const venice = {
  endpoint: "https://api.venice.ai/api/v1",
  name: "Venice · Uncensored",
  decision,
  worker,
  media: efpVeniceMedia,
} as const

/** Offer the single-action override only for a complete, saved template at the approved endpoint. */
export function hasVeniceTemplate(profile: ProviderProfile | null) {
  return profile?.baseUrl === venice.endpoint && profile.hasKey && profile.assignmentMode === "manual" &&
    profile.modelId === venice.decision.high && efpDesktopEfforts.every((effort) =>
      profile.autoModels?.[effort] === venice.decision[effort] &&
      profile.autoWorkerModels?.[effort] === venice.worker[effort]
    )
}
