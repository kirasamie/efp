import { brokerFrame, imageFrame, uploadFrame } from "@opencode/util/efp-media-format"
import { promisify } from "node:util"
import { inflate } from "node:zlib"

const decode = promisify(inflate)

/** Preserve the encoded pixels and their CRCs, dropping even encoder-added resolution tags. */
function pixels(bytes: Buffer) {
  const png = imageFrame(bytes, "image/png")?.png
  if (!png || png.trns || png.profile || png.color === 3 || png.animated) return
  const chunks = png.data.map(data => {
    const start = data.byteOffset - bytes.byteOffset
    return bytes.subarray(start - 8, start + data.length + 4)
  })
  return Buffer.concat([bytes.subarray(0, 33), ...chunks, bytes.subarray(-12)])
}

/** Convert the local frame before showing the preview. Consent and dispatch use the same bytes. */
export async function outboundFrame(encoded: string) {
  if (encoded.length > 13_333_336) return
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.length > 10_000_000 || bytes.toString("base64") !== encoded) return
  const frame = brokerFrame(bytes)
  if (!frame?.png) return
  if (!frame.png.profile) return encoded

  const profile = await decode(frame.png.profile, { maxOutputLength: 2_097_152 })
  if (profile.length < 132 || profile.readUInt32BE(0) !== profile.length || profile.toString("latin1", 36, 40) !== "acsp") return
  const { default: sharp } = await import("sharp")
  const convert = sharp(bytes, { limitInputPixels: 24_000_000, failOn: "warning" })
  let warning = false
  convert.on("warning", () => { warning = true })
  const converted = pixels(await convert.toColourspace("srgb").png().toBuffer())
  if (warning || !converted || converted.length > 10_000_000) return
  const safe = uploadFrame(converted)
  if (safe?.width !== frame.width || safe.height !== frame.height) return
  return converted.toString("base64")
}
