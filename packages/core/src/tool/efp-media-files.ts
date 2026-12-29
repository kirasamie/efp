import { createHash, randomUUID } from "node:crypto"
import { constants, type Stats } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { homedir } from "node:os"
import { imageFrame } from "@opencode/util/efp-media-format"

export const inputLimit = 10_000_000
export const imageLimit = 20_000_000
export const videoLimit = 80_000_000
const forbidden = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/
const unsafeSegment = /^[. ]|[ .]$|[<>:"\\|?*]|^(?:con|nul|prn|aux|conin\$|conout\$|(?:com|lpt)[\d¹²³])(?:\.|$)/i
const reference = /^(assets\/efp\/[a-f0-9]{32}\.(?:png|jpg|webp|mp4)) ([a-f0-9]{64})$/

/** Desktop can only import relative PNG/JPEG files from a specific local folder. */
export function projectRoot(directory: string) {
  const root = path.resolve(directory)
  if (root.length > 4096 || root === path.parse(root).root || !path.relative(root, homedir())) return
  if (/^(?:\\\\|\/\/)/.test(root) || /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(root) || forbidden.test(root)) return
  return root
}

/** Reject absolute, hidden, virtual and ambiguous Windows names before any filesystem access. */
export function safeRelative(value: string) {
  return (
    value.length <= 512 &&
    !forbidden.test(value) &&
    value.split("/").every((part) => part.length > 0 && !unsafeSegment.test(part))
  )
}

export function projectPath(value: string) {
  return safeRelative(value) && /\.(?:png|jpe?g)$/i.test(value)
}

/** A media fingerprint never includes the instruction or API credentials. */
export function digest(data: Uint8Array | string) {
  return createHash("sha256").update(data).digest("hex")
}

/** Offer the permission system every possible exact target before starting a paid request. */
export function targets(operation: string, source: string) {
  const stem = "assets/efp/" + randomUUID().replaceAll("-", "")
  if (operation === "video") return [stem + ".mp4"]
  if (operation === "copy") return [stem + (/\.png$/i.test(source) ? ".png" : ".jpg")]
  return [stem + ".png", stem + ".jpg", stem + ".webp"]
}

function sameFile(previous: Stats, current: Stats) {
  return current.isFile() && current.nlink === 1 && previous.dev === current.dev && previous.ino === current.ino
}

/** Check every ancestor, including existing junctions. Never create caller-supplied folders. */
export async function directory(root: string, parts: readonly string[], create = false) {
  if (parts.some((part) => part.includes("/") || !safeRelative(part))) throw new Error("invalid directory")
  if (create && (parts.length !== 2 || parts[0] !== "assets" || parts[1] !== "efp")) throw new Error("invalid output")
  let parent = root
  const added: string[] = []
  if (path.relative(parent, await fs.realpath(parent))) throw new Error("unsafe root")
  for (const part of parts) {
    parent = path.join(parent, part)
    if (create) {
      await fs.mkdir(parent).then(
        () => added.push(parent),
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error
        },
      )
    }
    if (!(await fs.lstat(parent)).isDirectory() || path.relative(parent, await fs.realpath(parent)))
      throw new Error("unsafe parent")
  }
  return added
}

/** Limit reads by the initial stat and check the same single-linked file both before and after the read. */
export async function read(root: string, relative: string, max: number, min = 12) {
  if (!safeRelative(relative)) throw new Error("invalid path")
  const file = path.join(root, relative)
  await directory(root, relative.split("/").slice(0, -1))
  const before = await fs.lstat(file)
  if (!before.isFile() || before.nlink !== 1 || before.size < min || before.size > max) throw new Error("invalid file")
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const ensure = async () => {
      const current = await handle.stat()
      if (
        !sameFile(before, current) ||
        !sameFile(before, await fs.lstat(file)) ||
        current.size !== before.size ||
        current.mtimeMs !== before.mtimeMs ||
        current.ctimeMs !== before.ctimeMs ||
        path.relative(file, await fs.realpath(file))
      )
        throw new Error("changed file")
    }
    await ensure()
    const bytes = Buffer.alloc(before.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error("short file")
      offset += bytesRead
    }
    await ensure()
    return bytes
  } finally {
    await handle.close()
  }
}

/** Identify the supported formats by their bytes, independent of the broker's content type. */
export function format(bytes: Buffer) {
  if (bytes.length < 12) return
  if (bytes.toString("hex", 0, 8) === "89504e470d0a1a0a") return "png"
  if (bytes.toString("hex", 0, 3) === "ffd8ff") return "jpg"
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp"
  if (bytes.toString("latin1", 4, 8) === "ftyp" && bytes.readUInt32BE(0) >= 12 && bytes.readUInt32BE(0) <= bytes.length)
    return "mp4"
}

/** Return a bounded, checked source without following a link outside the project. */
export async function source(root: string, relative: string) {
  if (!projectPath(relative)) throw new Error("invalid source")
  const bytes = await read(root, relative, inputLimit)
  const frame = imageFrame(bytes, /\.png$/i.test(relative) ? "image/png" : "image/jpeg")
  if (!frame) throw new Error("invalid format")
  return { bytes, sha: digest(bytes), frame }
}

/** Verify the destination chain after edit approval and before handing anything to the broker. */
export function prepare(root: string) {
  return directory(root, ["assets", "efp"], true)
}

/** Recheck the stored receipt each time a marker is used. */
export async function verified(root: string, receipt: string) {
  const match = reference.exec(receipt)
  if (!match) return
  const [, relative, sha] = match
  const bytes = await read(root, relative, relative.endsWith(".mp4") ? videoLimit : imageLimit)
  if (digest(bytes) === sha) return relative
}

/** Create one fresh approved name and remove only our own incomplete output on failure. */
export async function save(root: string, relative: string, bytes: Buffer, sha: string) {
  const receipt = relative + " " + sha
  if (!reference.test(receipt)) throw new Error("invalid output")
  await directory(root, ["assets", "efp"])
  const file = path.join(root, relative)
  const handle = await fs.open(file, "wx", 0o600)
  const own = await handle.stat().catch(async (error) => {
    await handle.close()
    throw error
  })
  try {
    try {
      if (!sameFile(own, await fs.lstat(file)) || path.relative(file, await fs.realpath(file)))
        throw new Error("unsafe target")
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (!(await verified(root, receipt))) throw new Error("unconfirmed copy")
    return receipt
  } catch (error) {
    if (sameFile(own, await fs.lstat(file)) && !path.relative(file, await fs.realpath(file))) await fs.unlink(file)
    throw error
  }
}
