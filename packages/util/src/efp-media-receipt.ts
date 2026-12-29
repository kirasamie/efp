import { Schema } from "effect"

/** The snapshot describes verified bytes at save time. It never gives permission to read the file. */
const Edge = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8192 }))
export const EfpImageInfo = Schema.Struct({
  width: Edge,
  height: Edge,
  transparency: Schema.Literals(["opaque", "transparent", "unknown"]),
}).check(Schema.makeFilter(({ width, height }) => width * height <= 24_000_000))
export type EfpImageInfo = typeof EfpImageInfo.Type

const Warning = Schema.Literals([
  "size-changed", "aspect-changed", "transparency-lost", "transparency-unverified", "animated-source", "undo-unavailable",
  "video-ack-unconfirmed",
])
const Operation = Schema.Literals(["edit", "copy", "generate", "video"])

/** Derive warnings from the measured values at both ends of the tool boundary. */
export function imageWarnings(operation: typeof Operation.Type, source?: EfpImageInfo, image?: EfpImageInfo) {
  const warnings: (typeof Warning.Type)[] = []
  if (operation === "copy" || !image) return warnings
  if (source && (image.width !== source.width || image.height !== source.height)) {
    warnings.push("size-changed")
    if (image.width * source.height !== image.height * source.width) warnings.push("aspect-changed")
  }
  if (source?.transparency === "transparent" && image.transparency === "opaque") warnings.push("transparency-lost")
  if (image.transparency === "unknown" || source?.transparency === "unknown") warnings.push("transparency-unverified")
  return warnings
}

export const EfpMediaReceipt = Schema.Struct({
  status: Schema.Literal("saved"),
  operation: Operation,
  asset: Schema.String.check(Schema.isPattern(/^assets\/efp\/[0-9a-f]{32}\.(?:png|jpg|webp|mp4)$/)),
  effort: Schema.Literals(["low", "standard", "high"]),
  model: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,128}$/))),
  estimatedUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 80_000_000 })),
  image: Schema.optionalKey(EfpImageInfo),
  sourceImage: Schema.optionalKey(EfpImageInfo),
  warnings: Schema.Array(Warning).check(Schema.isMaxLength(5)),
}).check(Schema.makeFilter((value) => {
  const video = value.operation === "video"
  if (video !== value.asset.endsWith(".mp4") || video === !!value.image) return false
  if (!video && value.bytes > 20_000_000) return false
  const warnings = imageWarnings(value.operation, value.sourceImage, value.image)
  if (value.warnings.includes("undo-unavailable")) warnings.push("undo-unavailable")
  if (video && value.warnings.includes("video-ack-unconfirmed")) warnings.push("video-ack-unconfirmed")
  if (value.operation === "copy" && value.warnings.includes("animated-source")) warnings.push("animated-source")
  if (value.warnings.length !== warnings.length || warnings.some((item) => !value.warnings.includes(item))) return false
  if (value.operation === "copy") {
    const { image, sourceImage } = value
    return value.model === null && value.estimatedUsd === 0 && value.bytes <= 10_000_000 && !!image && !!sourceImage &&
      image.width === sourceImage.width && image.height === sourceImage.height &&
      image.transparency === sourceImage.transparency && !value.asset.endsWith(".webp")
  }
  return !!value.model && (video || (value.operation === "edit") === !!value.sourceImage)
}))

export type EfpMediaReceipt = typeof EfpMediaReceipt.Type
