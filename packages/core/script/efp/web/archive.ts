import { Uint8ArrayReader, ZipReader, type Entry } from "@zip.js/zip.js"
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { crc32, createInflateRaw } from "node:zlib"

const inputLimit = 128 * 1024 * 1024
const outputLimit = 256 * 1024 * 1024
const fileLimit = 8192
const reserved = /^(?:aux|con|conin\$|conout\$|clock\$|nul|prn|com\d|lpt\d)(?:\.|$)/i
const shortcut = /(?:\.(?:lnk|url|scf|website|webloc|desktop|library-ms|search-ms|searchconnector-ms)|^desktop\.ini|^autorun\.inf)$/i

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error()
}

type Item = { file: string; start: number; end: number; entry: Entry; flags: number }

/** Register implicit parents too. A later directory entry may confirm one, but may never rename it. */
function inventory() {
  const names = new Map<string, { path: string; directory: boolean; explicit: boolean }>()
  const directories: string[] = []
  const register = (entry: Entry) => {
    const name = entry.filename
    check(name.length <= 1024 && name.endsWith("/") === entry.directory)
    check(Buffer.compare(entry.rawFilename, Buffer.from(name)) === 0)
    const parts = (entry.directory ? name.slice(0, -1) : name).split("/")
    check(parts.length <= 32)
    let path = ""
    for (const [index, part] of parts.entries()) {
      // The distribution uses printable ASCII. Exclude device names, ADS, 8.3 aliases and hidden control files.
      check(/^[!-~]{1,255}$/.test(part) && !/^[.]|[.]$|[\\:*?"<>|]|~\d/.test(part))
      check(!reserved.test(part) && !shortcut.test(part))
      const explicit = index === parts.length - 1
      const directory = !explicit || entry.directory
      path = path ? path + "/" + part : part
      const key = path.toLowerCase()
      const current = names.get(key)
      if (current) {
        check(current.path === path && directory && current.directory && !(explicit && current.explicit))
        if (explicit) current.explicit = true
      } else {
        names.set(key, { path, directory, explicit })
        if (directory) directories.push(path)
        check(directories.length <= fileLimit)
      }
    }
    return path
  }
  return { directories, register }
}

/** Accept only ordinary GitHub upload-artifact records. No alternative names, link metadata or ZIP64 extensions. */
function record(data: Buffer, at: number, entry: Entry, file: string): Item {
  const local = entry.offset
  const flags = data.readUInt16LE(at + 8)
  const method = entry.compressionMethod
  const mode = (entry.externalFileAttributes >>> 16) & 0o170000
  const dos = entry.externalFileAttributes & 0xffff
  check(!entry.encrypted && !entry.zipCrypto && !entry.zip64 && entry.diskNumberStart === 0)
  check(mode === 0 || mode === (entry.directory ? 0o040000 : 0o100000))
  check((dos & ~0x31) === 0 && (!(dos & 0x10) || entry.directory))
  check((flags & ~0x080e) === 0 && (method === 0 || method === 8))
  check(method === 8 || entry.compressedSize === entry.uncompressedSize)
  if (entry.directory) check(method === 0 && entry.uncompressedSize === 0 && entry.signature === 0)
  check(data.readUInt32LE(at) === 0x02014b50 && data.readUInt32LE(at + 42) === local)
  check(data.readUInt16LE(at + 30) === 0 && data.readUInt16LE(at + 32) === 0)
  check(data.readUInt32LE(local) === 0x04034b50 && data.readUInt16LE(local + 6) === flags)
  check(data.readUInt16LE(local + 8) === method && data.readUInt16LE(local + 28) === 0)
  const length = data.readUInt16LE(local + 26)
  const start = local + 30 + length
  check(length === entry.rawFilename.length && data.subarray(local + 30, start).equals(entry.rawFilename))
  for (const [index, expected] of [entry.signature, entry.compressedSize, entry.uncompressedSize].entries()) {
    const value = data.readUInt32LE(local + 14 + index * 4)
    check(value === expected || ((flags & 8) !== 0 && value === 0))
  }
  return { entry, file, flags, start, end: start + entry.compressedSize }
}

function checkLayout(data: Buffer, items: Item[], central: number) {
  items.sort((a, b) => a.entry.offset - b.entry.offset)
  check(items[0].entry.offset === 0)
  for (const [index, { end, flags, entry }] of items.entries()) {
    const next = items[index + 1]?.entry.offset ?? central
    if (!(flags & 8)) {
      check(end === next)
      continue
    }
    // A streaming ZIP puts the CRC and both sizes after the body, with an optional descriptor signature.
    check(next === end + 12 || (next === end + 16 && data.readUInt32LE(end) === 0x08074b50))
    check(data.readUInt32LE(next - 12) === entry.signature)
    check(data.readUInt32LE(next - 8) === entry.compressedSize && data.readUInt32LE(next - 4) === entry.uncompressedSize)
  }
}

async function inspect(data: Buffer) {
  // Bound directory parsing independently of compressed data and reject split archives or appended content.
  const end = data.length - 22
  check(data.readUInt32LE(end) === 0x06054b50 && data.readUInt32LE(end + 4) === 0 && data.readUInt16LE(end + 20) === 0)
  const count = data.readUInt16LE(end + 10)
  const central = data.readUInt32LE(end + 16)
  const length = data.readUInt32LE(end + 12)
  check(count > 0 && count <= 2 * fileLimit && data.readUInt16LE(end + 8) === count)
  check(length <= count * (46 + 1024) && central + length === end)
  // zip.js 2.7 reads slice(...).buffer. Buffer.slice shares the entire ZIP's backing store.
  const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  const reader = new ZipReader(new Uint8ArrayReader(view), { useWebWorkers: false })
  const { directories, register } = inventory()
  const items: Item[] = []
  let offset = central
  let files = 0
  let size = 0
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      check(items.length < count)
      size += entry.uncompressedSize
      if (!entry.directory) files++
      check(size <= outputLimit && files <= fileLimit)
      items.push(record(data, offset, entry, register(entry)))
      offset += 46 + entry.rawFilename.length
    }
  } finally {
    await reader.close()
  }
  check(offset === end && items.length === count && files > 0)
  checkLayout(data, items, central)
  return { directories, items }
}

async function checkedDirectory(path: string) {
  const stat = await lstat(path)
  check(stat.isDirectory() && !stat.isSymbolicLink() && !relative(path, await realpath(path)))
  return stat
}

function* chunks(bytes: Buffer) {
  for (let at = 0; at < bytes.length; at += 32768) yield bytes.subarray(at, at + 32768)
}

async function write(root: string, data: Buffer, { file, start, end, entry }: Item) {
  const target = join(root, file)
  await checkedDirectory(dirname(target))
  const handle = await open(target, "wx", 0o600)
  try {
    const owner = await handle.stat()
    check(owner.isFile() && owner.nlink === 1 && !relative(target, await realpath(target)))
    let written = 0
    let crc = 0
    const consume = async (source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) => {
      for await (const part of source) {
        check(part.byteLength <= entry.uncompressedSize - written)
        crc = crc32(part, crc)
        let offset = 0
        while (offset < part.byteLength) {
          const { bytesWritten } = await handle.write(part, offset, part.byteLength - offset)
          check(bytesWritten > 0)
          offset += bytesWritten
          written += bytesWritten
        }
      }
    }
    const body = chunks(data.subarray(start, end))
    if (entry.compressionMethod === 8) {
      const inflate = createInflateRaw()
      await pipeline(body, inflate, consume)
      check(inflate.bytesWritten === entry.compressedSize)
    } else await consume(body)
    const actual = await lstat(target)
    check(written === entry.uncompressedSize && crc === entry.signature && actual.size === written)
    check(actual.isFile() && actual.nlink === 1 && actual.dev === owner.dev && actual.ino === owner.ino)
  } finally {
    await handle.close()
  }
}

/** The caller verifies the artifact digest, creates a private mkdtemp directory and removes it on any failure. */
export async function extractWebArtifact(bytes: Uint8Array, directory: string): Promise<void> {
  try {
    check(bytes.byteLength >= 22 && bytes.byteLength <= inputLimit)
    const data = Buffer.from(bytes)
    const root = resolve(directory)
    const owner = await checkedDirectory(root)
    check(root !== dirname(root) && (process.platform === "win32" || (owner.mode & 0o077) === 0))
    check((await readdir(root)).length === 0)
    const { directories, items } = await inspect(data)
    for (const folder of directories) {
      const destination = join(root, folder)
      await checkedDirectory(dirname(destination))
      await mkdir(destination, { mode: 0o700 })
    }
    for (const item of items) if (!item.entry.directory) await write(root, data, item)
    const current = await checkedDirectory(root)
    check(current.dev === owner.dev && current.ino === owner.ino)
  } catch {
    // Filesystem and ZIP errors may contain private paths or untrusted entry names.
    throw new Error("Invalid or unsafe EFP artifact")
  }
}
