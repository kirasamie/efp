import { Schema } from "effect"

/** Approved media preset data shared by the Desktop adapter and its settings preview. */
export const efpVeniceMedia = {
  low: { edit: "qwen-image-2-1-turbo-edit", generate: "chroma", video: "480p" },
  standard: { edit: "qwen-edit-uncensored", generate: "qwen-image-2-1-turbo", video: "720p" },
  high: { edit: "qwen-image-2-1-pro-edit", generate: "qwen-image-2-1-pro", video: "1080p" },
} as const

/** Compatibility alias for the original manual image-edit command, independent of chat model choice. */
export const efpDesktopImageCommand = efpVeniceMedia.standard.edit
/** Reserved for retrieving a previously accepted video in the current Build session. */
export const efpDesktopVideoResumeCommand = "efp-video-resume"

export function isEfpVideoResume(text: string) {
  return text.trimStart().split(/\s/, 1)[0] === "/" + efpDesktopVideoResumeCommand
}

/** Closed set of path-free errors that the shared gateway may expose for this command. */
export const efpVideoResumeErrors = {
  pending: "Video still pending. Use /efp-video-resume manually later in this chat.",
  missing: "No video is available to retrieve in this project and chat.",
  scope: "Use the original top-level Desktop Build session after the current task finishes.",
  arguments: "Use /efp-video-resume without arguments or attachments.",
  cancelled: "Video retrieval was cancelled in Desktop.",
  permission: "Video retrieval was denied. Check the session permissions.",
  delivery: "MP4 saved in assets/efp. Desktop did not confirm delivery. Do not download it again.",
} as const

export function efpVideoResumeIssue(message: string) {
  for (const key of ["pending", "missing", "scope", "arguments", "cancelled", "permission", "delivery"] as const) {
    if (message === efpVideoResumeErrors[key]) return key
  }
}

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

/** Bound Desktop operation. Project settings cannot choose the broker origin or inject headers. */
export type EfpDesktopMedia = (body: string, signal: AbortSignal) => Promise<Response>

/** Holds the approved model identity and an in-memory transport unavailable to project settings. */
export interface EfpDesktopModel {
  readonly revision: string
  readonly modelId: string
  readonly modelIds?: ReadonlyArray<string>
  readonly autoModels?: EfpDesktopAutoModels
  readonly autoWorkerModels?: EfpDesktopAutoModels
  readonly autoReviewModels?: EfpDesktopAutoModels
  readonly media?: EfpDesktopMedia
  /** The managed client binds the session outside project-controlled provider hooks. */
  readonly fetchForSession?: (modelID: string, id: string, parentID?: string, rootID?: string) => typeof globalThis.fetch
  readonly fetch: typeof globalThis.fetch
}
