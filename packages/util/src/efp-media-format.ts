import { crc32 } from "node:zlib"

const pngMagic = Buffer.from("89504e470d0a1a0a", "hex")

/** Bound the decoded surface before a native preview or an asset reaches the project. */
function dimensions(width: number, height: number) {
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 24_000_000
}

/** Walk the actual PNG chunks. A magic prefix or a truncated stream is not a receipt. */
function png(bytes: Buffer) {
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(pngMagic) || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString("latin1", 12, 16) !== "IHDR" || !dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return false
  let data = false
  let offset = 8
  for (let count = 0; offset + 12 <= bytes.length && count < 65_536; count++) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + length + 12
    if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false
    const type = bytes.toString("latin1", offset + 4, offset + 8)
    if (type === "IHDR" && offset !== 8) return false
    if (type === "IDAT" && length) data = true
    if (type === "IEND") return data && !length && end === bytes.length
    offset = end
  }
  return false
}

/** Accept sequential and progressive JPEGs with a bounded frame preceding scan data. */
function jpeg(bytes: Buffer) {
  if (bytes.length < 32 || bytes.readUInt16BE() !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false
  let frame = false
  let offset = 2
  while (offset + 4 < bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++
    if (offset + 3 >= bytes.length) return false
    const marker = bytes.readUInt8(offset)
    const size = bytes.readUInt16BE(offset + 1)
    if (size < 2 || offset + size >= bytes.length) return false
    if (marker === 0xda) return frame && size >= 6 && offset + size + 3 < bytes.length
    if (marker >= 0xc0 && marker <= 0xc3) {
      if (frame || size < 8 || !dimensions(bytes.readUInt16BE(offset + 6), bytes.readUInt16BE(offset + 4))) return false
      frame = true
    }
    offset += size + 1
  }
  return false
}

/** WebP can arrive as an image edit even when the source was a PNG. Reject animated containers. */
function webp(bytes: Buffer) {
  if (bytes.length < 30 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.readUInt32LE(4) !== bytes.length - 8 ||
      bytes.toString("latin1", 8, 12) !== "WEBP") return false
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString("latin1", offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    if (start + size > bytes.length) return false
    if (kind === "VP8X" && (size !== 10 || bytes.readUInt8(start) & 2 ||
      !dimensions(bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1))) return false
    if (kind === "VP8 " && size > 10 && bytes.readUIntBE(start + 3, 3) === 0x9d012a)
      return dimensions(bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff)
    if (kind === "VP8L" && size > 5 && bytes.readUInt8(start) === 0x2f) {
      const flags = bytes.readUInt32LE(start + 1)
      return dimensions((flags & 0x3fff) + 1, ((flags >>> 14) & 0x3fff) + 1)
    }
    offset = start + size + (size & 1)
  }
  return false
}

/** Verify declared type, dimensions and framing without treating a remote response as executable content. */
export function validateImage(bytes: Buffer, type: string): type is "image/png" | "image/jpeg" | "image/webp" {
  if (type === "image/png") return png(bytes)
  if (type === "image/jpeg") return jpeg(bytes)
  return type === "image/webp" && webp(bytes)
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
