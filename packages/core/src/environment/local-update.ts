import { createHash, randomUUID } from "node:crypto"
import { constants, type Stats } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import type { FileSystem } from "@opencode/schema/filesystem"
import { Effect, Schema } from "effect"
import { UnavailableError } from "../filesystem/error.js"

const limit = 2 * 1024 * 1024

/** Refuses unsupported text and targets without disclosing host paths to the caller. */
export class UpdateRejected extends Schema.TaggedError<UpdateRejected>()("FileSystem.UpdateRejected", {
  message: Schema.String,
}) {}

const rejected = () => new UpdateRejected({ message: "Expected an existing local UTF-8 text file of at most 2 MiB" })

/** Create exactly one empty entry, using exclusive OS operations even with external writers. */
export function createEntry(
  directory: string,
  root: string,
  input: FileSystem.CreateInput & { readonly path: string },
) {
  return Effect.tryPromise({
    try: async (): Promise<FileSystem.Create> => {
      const segments = editorPath(directory, root, input.path)
      const target = await existingParent(root, segments)
      const parent = path.dirname(target)
      if (path.relative(parent, await fs.realpath(parent))) throw rejected()
      try {
        if (input.kind === "directory") await fs.mkdir(target)
        else {
          const file = await fs.open(target, "wx")
          await file.close()
        }
        return { status: "created" }
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          !["EEXIST", "EISDIR", "EPERM", "EACCES"].includes(String(error.code))
        )
          throw error
        const occupied = await entry(target)
        if (!occupied.isDirectory() && !(occupied.isFile() && occupied.nlink === 1)) throw rejected()
        return { status: "exists" }
      }
    },
    catch: (error) =>
      error instanceof UpdateRejected ? error : new UnavailableError({ message: "Could not safely create the entry" }),
  }).pipe(Effect.uninterruptible)
}

/** Finish the write or cleanup before releasing the transaction lock on disconnect. */
export function updateFile(directory: string, root: string, input: FileSystem.UpdateInput & { readonly path: string }) {
  return Effect.tryPromise({
    try: () => save(directory, root, input),
    catch: (error) =>
      error instanceof UpdateRejected ? error : new UnavailableError({ message: "Could not safely update the file" }),
  }).pipe(Effect.uninterruptible)
}

/** The destination is never opened for truncation. Recheck the version after flushing the staged bytes. */
async function save(
  directory: string,
  root: string,
  input: FileSystem.UpdateInput & { readonly path: string },
): Promise<FileSystem.Update> {
  const segments = editorPath(directory, root, input.path)
  if (input.content.length > limit) throw rejected()
  const bytes = Buffer.from(input.content, "utf8")
  if (bytes.length > limit || bytes.toString("utf8") !== input.content || binary.test(input.content)) throw rejected()
  const target = path.join(root, ...segments)
  const before = await inspect(root, segments)
  if (before.hash !== input.expectedSha256) return { status: "conflict", content: before.content }
  const temporary = path.join(path.dirname(target), ".editor-" + randomUUID() + ".tmp")
  const handle = await fs.open(temporary, "wx", 0o600)
  let committed = false
  try {
    try {
      await handle.writeFile(bytes)
      await handle.chmod(before.stat.mode & 0o777)
      await handle.sync()
    } finally {
      await handle.close()
    }
    const current = await inspect(root, segments)
    if (!sameFile(before.stat, current.stat) || current.hash !== input.expectedSha256)
      return { status: "conflict", content: current.content }
    await fs.rename(temporary, target)
    committed = true
    return { status: "saved" }
  } finally {
    if (!committed) await fs.unlink(temporary)
  }
}

const binary = /[\x00-\x08\x0e-\x1f\x7f]/

/** Require canonical local roots and portable names, including Windows device and stream exclusions. */
function editorPath(directory: string, root: string, name: string) {
  const segments = name.split("/")
  if (
    !path.isAbsolute(directory) ||
    path.parse(root).root === root ||
    /^[\\/]{2}/.test(directory) ||
    root.split(path.sep).some((part) => /^(\.git|git~\d+)$/i.test(part)) ||
    path.relative(directory, root) ||
    segments.some(
      (part) =>
        !part ||
        /[\\:*?"<>|\x00-\x1f]|[. ]$|^\.git$|^git~\d+$|^(con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i.test(
          part,
        ),
    )
  )
    throw new UpdateRejected({ message: "Invalid editor path" })
  return segments
}

/** Validate existing ancestors with lstat so neither symlinks nor junctions redirect the operation. */
async function existingParent(root: string, segments: string[]) {
  let target = root
  for (const part of segments) {
    if (!(await entry(target)).isDirectory()) throw rejected()
    target = path.join(target, part)
  }
  return target
}

/** Check the final link count and file identity before consuming any bytes. */
async function inspect(root: string, segments: string[]) {
  const target = await existingParent(root, segments)
  const stat = await entry(target)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || path.relative(target, await fs.realpath(target)))
    throw rejected()
  await fs.access(target, constants.W_OK)
  const file = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!sameFile(stat, await file.stat())) throw rejected()
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const result = await file.read(bytes, offset, stat.size - offset, offset)
      if (!result.bytesRead) throw rejected()
      offset += result.bytesRead
    }
    const content = bytes.toString("utf8")
    if (!Buffer.from(content).equals(bytes) || binary.test(content) || !sameFile(stat, await file.stat()))
      throw rejected()
    return { stat, content, hash: createHash("sha256").update(bytes).digest("hex") }
  } finally {
    await file.close()
  }
}

/** lstat keeps symlinks and junctions distinct from regular files and directories. */
function entry(target: string) {
  return fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw rejected()
    throw error
  })
}

/** Detect replacement, new links and in-place changes while reading. */
function sameFile(before: Stats, after: Stats) {
  return (
    after.isFile() &&
    after.nlink === 1 &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  )
}
