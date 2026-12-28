import { efpVeniceMedia } from "@opencode/schema/efp-desktop-runtime"
import { Option, Schema } from "effect"
import type { MediaInput } from "./media"

/** Only this exact saved HTTPS API owns the Venice media preset. */
export const veniceOrigin = "https://api.venice.ai/api/v1"

const Money = Schema.Struct({ usd: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)) })

const names = Schema.Array(Schema.String)
/** An unrelated malformed catalog entry must not activate or disable an approved model. */

const catalog = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Array(Schema.Unknown) }))

const id = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))

const model = Schema.decodeUnknownOption(Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["inpaint", "image", "video"]),
  model_spec: Schema.Struct({
    offline: Schema.Literal(false),
    uncensored: Schema.Literal(true),
    constraints: Schema.Struct({
      promptCharacterLimit: Schema.optionalKey(Schema.Number),
      prompt_character_limit: Schema.optionalKey(Schema.Number),
      resolutions: Schema.optionalKey(names),
      durations: Schema.optionalKey(names),
      model_type: Schema.optionalKey(Schema.String),
      aspect_ratios: Schema.optionalKey(names),
      audio_configurable: Schema.optionalKey(Schema.Boolean),
    }),
    pricing: Schema.optionalKey(Schema.Struct({
      generation: Schema.optionalKey(Money),
      inpaint: Schema.optionalKey(Money),
      resolutions: Schema.optionalKey(Schema.Record(Schema.String, Money)),
      inputImages: Schema.optionalKey(Schema.Struct({ included: Schema.Number })),
      quality: Schema.optionalKey(Schema.Unknown),
    })),
  }),
}))

/** Route by operation and the already pinned effort. Never honor a model suggested by a tool call. */
export function mediaTarget(input: MediaInput) {
  const preset = efpVeniceMedia[input.effort]

  if (input.operation === "video") {
    const mode = input.image ? "image-to-video" : "text-to-video"

    return { type: "video", id: "wan-3-0-" + mode, mode, resolution: preset.video } as const
  }

  const selected = preset[input.operation]

  const resolution = selected === "chroma" || selected === "qwen-edit-uncensored" ? undefined
    : input.effort === "high" ? "2K" : "1K"

  return { type: input.operation === "edit" ? "inpaint" : "image", id: selected, resolution } as const
}

type Target = ReturnType<typeof mediaTarget>

/** Require one unambiguous active listing, its current uncensored declaration and matching output mode. */
export function mediaPlan(target: Target, payload: Schema.Json, length: number) {
  const list = Option.getOrUndefined(catalog(payload))
  const rows = list?.data.filter(row => Option.getOrUndefined(id(row))?.id === target.id)

  if (rows?.length !== 1) return
  const match = Option.getOrUndefined(model(rows[0]))

  if (!match || match.type !== target.type) return
  const { constraints, pricing } = match.model_spec
  const resolution = target.resolution

  if (resolution && !constraints.resolutions?.includes(resolution)) return

  if (target.type === "video") {
    const aspect = target.mode === "image-to-video" ? "adaptive" : "16:9"

    if (constraints.model_type !== target.mode || !constraints.durations?.includes("5s") ||
      !constraints.aspect_ratios?.includes(aspect) || !constraints.audio_configurable ||
      !(constraints.prompt_character_limit && constraints.prompt_character_limit >= length)) return

    return {
      kind: "video",
      settings: resolution + " · 5 s",
      options: { model: target.id, duration: "5s", resolution, aspect_ratio: aspect, audio: false },
    } as const
  }

  if (!pricing || pricing.quality !== undefined || !constraints.promptCharacterLimit ||
      constraints.promptCharacterLimit < length ||
      (pricing.inputImages && target.type === "inpaint" && pricing.inputImages.included < 1)) return

  const usd = resolution ? pricing.resolutions?.[resolution]?.usd :
    (target.type === "inpaint" ? pricing.inpaint : pricing.generation)?.usd

  if (!usd) return
  const options = resolution ? { resolution } : {}

  if (target.type === "inpaint") return {
    kind: "image", endpoint: "/image/edit", usd,
    settings: resolution ?? "Auto", options: { model: target.id, aspect_ratio: "auto", ...options },
  } as const

  return {
    kind: "image", endpoint: "/image/generate", usd,
    settings: resolution ?? "1024 × 1024",
    options: { model: target.id, format: "png", return_binary: true, variants: 1,
      ...(resolution ? { ...options, aspect_ratio: "1:1" } : { width: 1024, height: 1024 }) },
  } as const
}
