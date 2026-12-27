import { Schema } from "effect"

/** A bounded model identifier proposed by the approved Desktop profile. */
export const EfpDesktopModelId = Schema.String.check(Schema.isPattern(/^[!-~]{1,256}$/))

/** Four Desktop connections allow at most 64 distinct physical model IDs including the primary. */
export const EfpDesktopAdditionalModels = Schema.Array(EfpDesktopModelId).check(Schema.isMaxLength(63))

/** One explicit text-chat assignment per effort. Missing levels are unavailable. */
export const EfpDesktopAutoModels = Schema.Struct({
  low: Schema.optionalKey(EfpDesktopModelId),
  standard: Schema.optionalKey(EfpDesktopModelId),
  high: Schema.optionalKey(EfpDesktopModelId),
})
export type EfpDesktopAutoModels = typeof EfpDesktopAutoModels.Type

export const efpDesktopEfforts = ["low", "standard", "high"] as const
export const EfpDesktopEffort = Schema.Literals(efpDesktopEfforts)
export type EfpDesktopEffort = typeof EfpDesktopEffort.Type

/** Reserves the exact, case-sensitive catalog ID for a Desktop Auto selection. */
export function efpDesktopAutoModelId(effort: EfpDesktopEffort) {
  return `efp-auto:${effort}`
}

/** Recognizes only known virtual model IDs. */
export function efpDesktopAutoEffort(modelId: string) {
  return efpDesktopEfforts.find((effort) => efpDesktopAutoModelId(effort) === modelId)
}

/** Reserved model provider ID for the locally configured EFP Desktop connection. */
export const efpDesktopProviderId = "efp-desktop"

/** The model route uses a fixed logical origin. Only the Desktop broker can resolve it. */
export const efpDesktopModelUrl = "https://efp-desktop.invalid/v1"

/** Holds the approved model identity and an in-memory transport unavailable to project settings. */
export interface EfpDesktopModel {
  readonly revision: string
  readonly modelId: string
  readonly modelIds?: ReadonlyArray<string>
  readonly autoModels?: EfpDesktopAutoModels
  readonly autoWorkerModels?: EfpDesktopAutoModels
  readonly autoReviewModels?: EfpDesktopAutoModels
  readonly fetch: typeof globalThis.fetch
}
