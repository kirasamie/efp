import { crc32 } from "node:zlib"

const pngMagic = Buffer.from("89504e470d0a1a0a", "hex")

/** Bound the decoded surface before a native preview or an asset reaches the project. */
function dimensions(width: number, height: number) {
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 24_000_000
}

export interface ImageFrame {
  width: number
  height: number
  /** WebP may declare alpha without actually using any transparent pixels. */
  transparency: "opaque" | "unknown"
  png?: {
    depth: number
    color: number
    interlaced: boolean
    animated: boolean
    metadata: boolean
    profile?: Buffer
    exif: boolean
    data: readonly Buffer[]
    trns?: Buffer
  }
}

/** Walk the actual PNG chunks. A magic prefix or a truncated stream is not a receipt. */
function png(bytes: Buffer): ImageFrame | undefined {
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(pngMagic) || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString("latin1", 12, 16) !== "IHDR") return
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const depth = bytes[24]
  const color = bytes[25]
  if (!dimensions(width, height) || bytes[26] || bytes[27] || bytes[28] > 1) return
  if (![0, 2, 3, 4, 6].includes(color) || ![1, 2, 4, 8, 16].includes(depth) ||
      (color !== 0 && color !== 3 && depth < 8) || (color === 3 && depth === 16)) return
  const data: Buffer[] = []
  let trns: Buffer | undefined
  let animated = false
  let metadata = false
  let profile: Buffer | undefined
  let exif = false
  let palette = 0
  let offset = 8
  for (let count = 0; offset + 12 <= bytes.length && count < 65_536; count++) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + length + 12
    if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return
    const type = bytes.toString("latin1", offset + 4, offset + 8)
    if (type === "IHDR" && offset !== 8) return
    if (type === "acTL") animated = true
    if (type === "eXIf") exif = true
    if (type === "iCCP") {
      if (profile || data.length || palette || length > 2_097_152) return
      const chunk = bytes.subarray(offset + 8, end - 4)
      const delimiter = chunk.indexOf(0)
      if (delimiter < 1 || delimiter > 79 || chunk[delimiter + 1] !== 0 || delimiter + 2 >= chunk.length) return
      profile = chunk.subarray(delimiter + 2)
    } else if (type !== "IHDR" && type !== "IDAT" && type !== "IEND") metadata = true
    if (type === "PLTE") {
      if (palette || data.length || !length || length > 768 || length % 3 || color === 0 || color === 4) return
      palette = length / 3
    }
    if (type === "tRNS") {
      if (trns || data.length || !length || color === 4 || color === 6 ||
          (color === 0 && length !== 2) || (color === 2 && length !== 6) || (color === 3 && length > palette)) return
      trns = bytes.subarray(offset + 8, end - 4)
    }
    if (type === "IDAT" && length) data.push(bytes.subarray(offset + 8, end - 4))
    if (type === "IEND") {
      if (!data.length || length || end !== bytes.length || (color === 3 && !palette)) return
      return {
        width, height,
        transparency: trns || color === 4 || color === 6 ? "unknown" : "opaque",
        png: { color, depth, data, animated, metadata, exif, interlaced: bytes[28] === 1,
          ...(trns && { trns }), ...(profile && { profile }) },
      }
    }
    offset = end
  }
}

/** Accept sequential and progressive JPEGs with a bounded frame preceding scan data. */
function jpeg(bytes: Buffer): ImageFrame | undefined {
  if (bytes.length < 32 || bytes.readUInt16BE() !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return
  let frame: ImageFrame | undefined
  let offset = 2
  while (offset + 4 < bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++
    if (offset + 3 >= bytes.length) return
    const marker = bytes.readUInt8(offset)
    const size = bytes.readUInt16BE(offset + 1)
    if (size < 2 || offset + size >= bytes.length) return
    if (marker === 0xda) return size >= 6 && offset + size + 3 < bytes.length ? frame : undefined
    if (marker >= 0xc0 && marker <= 0xc3) {
      if (frame || size < 8) return
      const width = bytes.readUInt16BE(offset + 6)
      const height = bytes.readUInt16BE(offset + 4)
      if (!dimensions(width, height)) return
      frame = { width, height, transparency: "opaque" }
    }
    offset += size + 1
  }
}

/** Reject animation and mismatched canvases even if an earlier chunk looked like a complete image. */
function webp(bytes: Buffer): ImageFrame | undefined {
  if (bytes.length < 30 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.readUInt32LE(4) !== bytes.length - 8 ||
      bytes.toString("latin1", 8, 12) !== "WEBP") return
  let offset = 12
  let canvas: { width: number; height: number } | undefined
  let image: ImageFrame | undefined
  let alpha = false
  for (let count = 0; offset + 8 <= bytes.length && count < 65_536; count++) {
    const kind = bytes.toString("latin1", offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    if (start + size > bytes.length || kind === "ANIM" || kind === "ANMF") return
    if (kind === "VP8X") {
      if (offset !== 12 || size !== 10 || bytes[start] & 2) return
      canvas = { width: bytes.readUIntLE(start + 4, 3) + 1, height: bytes.readUIntLE(start + 7, 3) + 1 }
      alpha = !!(bytes[start] & 16)
    }
    if (kind === "ALPH") {
      if (!canvas || image || !size) return
      alpha = true
    }
    if (kind === "VP8 ") {
      if (image || size <= 10 || bytes.readUIntBE(start + 3, 3) !== 0x9d012a) return
      image = { width: bytes.readUInt16LE(start + 6) & 0x3fff, height: bytes.readUInt16LE(start + 8) & 0x3fff,
        transparency: alpha ? "unknown" : "opaque" }
    }
    if (kind === "VP8L") {
      if (image || size <= 5 || bytes[start] !== 0x2f) return
      const flags = bytes.readUInt32LE(start + 1)
      if (flags >>> 29) return
      // The lossless alpha bit is only a hint to decoders.
      image = { width: (flags & 0x3fff) + 1, height: ((flags >>> 14) & 0x3fff) + 1, transparency: "unknown" }
    }
    offset = start + size + (size & 1)
  }
  if (offset !== bytes.length || !image || !dimensions(image.width, image.height)) return
  if (canvas && (image.width !== canvas.width || image.height !== canvas.height)) return
  return image
}

/** Parse once so admission and the saved asset report use exactly the same dimensions. */
export function imageFrame(bytes: Buffer, type: string) {
  if (type === "image/png") return png(bytes)
  if (type === "image/jpeg") return jpeg(bytes)
  if (type === "image/webp") return webp(bytes)
}

export function validateImage(bytes: Buffer, type: string): type is "image/png" | "image/jpeg" | "image/webp" {
  return imageFrame(bytes, type) !== undefined
}

/** Only the local Desktop broker can receive a colour profile for conversion. */
export function brokerFrame(bytes: Buffer) {
  const frame = png(bytes)
  if (!frame?.png || frame.png.metadata || frame.png.interlaced || frame.png.depth !== 8) return
  return frame
}

/** No ancillary chunks, including colour profiles, may leave the machine. */
export function uploadFrame(bytes: Buffer) {
  const frame = brokerFrame(bytes)
  return frame?.png?.profile ? undefined : frame
}

/** Iterate ISO base media boxes within the enclosing box, including extended 64-bit sizes. */
function* boxes(bytes: Buffer) {
  let offset = 0
  for (let count = 0; offset + 8 <= bytes.length && count < 65_536; count++) {
    const type = bytes.toString("latin1", offset + 4, offset + 8)
    const size = bytes.readUInt32BE(offset)
    if (size === 1 && offset + 16 > bytes.length) return
    const length = size === 1 ? Number(bytes.readBigUInt64BE(offset + 8)) : size || bytes.length - offset
    const header = size === 1 ? 16 : 8
    if (length < header || offset + length > bytes.length) return
    yield { type, length, data: bytes.subarray(offset + header, offset + length) }
    offset += length
  }
}

/** Audio-only tracks and embedded strings named "trak" do not authorize a video receipt. */
function videoTrack(movie: Buffer) {
  for (const track of boxes(movie)) {
    if (track.type !== "trak") continue
    for (const media of boxes(track.data)) {
      if (media.type !== "mdia") continue
      for (const handler of boxes(media.data)) {
        if (handler.type === "hdlr" && handler.data.length >= 24 && handler.data.toString("latin1", 8, 12) === "vide")
          return true
      }
    }
  }
  return false
}

/** Require complete top-level MP4 framing, a video track and a media payload. */
export function validateVideo(bytes: Buffer) {
  let track = false
  let media = false
  let offset = 0
  for (const box of boxes(bytes)) {
    if (offset === 0 && (box.type !== "ftyp" || box.data.length < 8)) return false
    if (box.type === "moov" && videoTrack(box.data)) track = true
    if (box.type === "mdat" && box.data.length > 8) media = true
    offset += box.length
  }
  return track && media && offset === bytes.length
}
