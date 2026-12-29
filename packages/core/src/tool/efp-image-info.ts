import { brokerFrame, imageFrame, type ImageFrame } from "@opencode/util/efp-media-format"
import type { EfpImageInfo } from "@opencode/util/efp-media-receipt"
import { promisify } from "node:util"
import { inflate } from "node:zlib"

const decode = promisify(inflate)
type Png = NonNullable<ImageFrame["png"]>

/** PNG predictors use the reconstructed byte on the left, above and upper left, in that order. */
function predictor(filter: number, left: number, above: number, corner: number) {
  if (filter === 1) return left
  if (filter === 2) return above
  if (filter === 3) return (left + above) >>> 1
  const dl = Math.abs(above - corner)
  const da = Math.abs(left - corner)
  const dc = Math.abs(left + above - 2 * corner)
  if (dl <= da && dl <= dc) return left
  return da <= dc ? above : corner
}

/** Compare samples at their original depth, including indexed palettes and transparent colour keys. */
function translucent(row: Buffer, width: number, channels: number, png: Png) {
  const { color, depth, trns } = png
  const stride = depth === 16 ? 2 : 1
  const step = channels * stride
  for (let x = 0; x < width; x++) {
    const at = x * step
    if (color === 4 || color === 6) {
      const alpha = at + step - stride
      if (row[alpha] !== 255 || (stride === 2 && row[alpha + 1] !== 255)) return true
      continue
    }
    if (!trns) return false
    const first = depth < 8 ? (row[x * depth >>> 3] >>> (8 - depth - (x * depth & 7))) & ((1 << depth) - 1)
      : depth === 16 ? row.readUInt16BE(at) : row[at]
    if (color === 3) {
      if ((trns[first] ?? 255) !== 255) return true
      continue
    }
    if (first !== trns.readUInt16BE(0)) continue
    if (color === 0) return true
    const green = stride === 2 ? row.readUInt16BE(at + 2) : row[at + 1]
    const blue = stride === 2 ? row.readUInt16BE(at + 4) : row[at + 2]
    if (green === trns.readUInt16BE(2) && blue === trns.readUInt16BE(4)) return true
  }
  return false
}

/** Never infer visible transparency from a channel flag. Work only on checked, bounded PNG frames. */
async function pixels(frame: ImageFrame): Promise<EfpImageInfo> {
  const { width, height, transparency, png } = frame
  if (!png) return { width, height, transparency }
  if (png.animated || png.interlaced) return { width, height, transparency: "unknown" }
  const channels = png.color === 6 ? 4 : png.color === 4 ? 2 : png.color === 2 ? 3 : 1
  const stride = Math.ceil(channels * png.depth / 8)
  const length = Math.ceil(width * channels * png.depth / 8)
  const expected = (length + 1) * height
  // Do not inflate large 16-bit surfaces just to enrich a chat receipt.
  if (expected > 96 * 1024 * 1024) return { width, height, transparency: "unknown" }
  const scan = await decode(Buffer.concat(png.data), { maxOutputLength: expected })
  if (scan.length !== expected) throw new Error("Invalid PNG scan length")
  let previous: Buffer | undefined
  let transparent = false
  for (let pos = 0; pos < scan.length; pos += length + 1) {
    const filter = scan[pos]
    if (filter > 4) throw new Error("Invalid PNG filter")
    if (transparent || transparency === "opaque") continue
    const row = scan.subarray(pos + 1, pos + length + 1)
    if (filter !== 0) {
      for (let i = 0; i < length; i++) {
        const left = i >= stride ? row[i - stride] : 0
        const above = previous ? previous[i] : 0
        const corner = previous && i >= stride ? previous[i - stride] : 0
        row[i] = (row[i] + predictor(filter, left, above, corner)) & 255
      }
    }
    transparent = translucent(row, width, channels, png)
    previous = row
  }
  return { width, height, transparency: transparent ? "transparent" : "opaque" }
}

/** A header alone cannot establish that an image decodes. Canonicalize the outbound pixels before consent. */
export async function inspectImage(frame: ImageFrame, bytes: Buffer, upload = false) {
  if (upload && (frame.png?.animated || frame.png?.exif)) throw new Error("Unsupported frame orientation or animation")
  // The native decoder can repair an incomplete scan silently when the file still ends with EOI.
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const jpeg = await import("jpeg-js")
    const checked = jpeg.decode(bytes, {
      useTArray: true, formatAsRGBA: false, tolerantDecoding: false,
      maxResolutionInMP: 24, maxMemoryUsageInMB: 512,
    })
    if (checked.width !== frame.width || checked.height !== frame.height) throw new Error("JPEG size changed")
  }
  // Bun honours JPEG EXIF orientation. Only the original bytes are used for an exact local copy.
  const normalized = Buffer.from(await new Bun.Image(bytes, { autoOrient: true, maxPixels: 24_000_000 }).png().bytes())
  const decoded = upload ? brokerFrame(normalized) : imageFrame(normalized, "image/png")
  if (!decoded || (upload && normalized.length > 10_000_000)) throw new Error("Invalid normalized frame")
  if (frame.png && (decoded.width !== frame.width || decoded.height !== frame.height)) throw new Error("PNG size changed")
  const image = frame.png?.animated ? { width: frame.width, height: frame.height, transparency: "unknown" as const }
    : await pixels(decoded)
  return { image, upload: upload ? normalized : undefined }
}
