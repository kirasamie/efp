import type { Stats } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import * as Files from "../tool/efp-media-files.js"
import { type Journal, maxCode } from "./efp-media-undo-journal.js"

export class RecoveryRequired extends Error {}

export interface Change {
  readonly file: string
  readonly from: Buffer | null
  readonly to: Buffer | null
}

function decode(value: string) {
  const bytes = Buffer.from(value, "base64")
  if (bytes.toString("base64") !== value) throw new Error("invalid backup")
  return bytes
}

const parent = (root: string, file: string) => Files.directory(root, file.split("/").slice(0, -1))
const stat = (file: string) => fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error
  return undefined
})

async function check(root: string, file: string, expected: Buffer | null) {
  await parent(root, file)
  const entry = await stat(path.join(root, file))
  if (expected === null && !entry) return
  if (!entry || !expected || !entry.isFile() || entry.nlink !== 1 || entry.size !== expected.length)
    throw new Error("unexpected file")
  if (!(await Files.read(root, file, expected.length, 0)).equals(expected)) throw new Error("changed file")
  return entry
}

/** No file mutation until the entire group and, on redo, every backup have passed validation. */
export async function plan(root: string, journal: Journal, backup?: readonly string[]) {
  const changes: Change[] = []
  for (const { file, before, after } of journal.code) {
    const original = before === null ? null : decode(before)
    const result = decode(after)
    if (result.length > maxCode || (original && original.length > maxCode)) throw new Error("oversized code")
    const change = backup ? { file, from: original, to: result } : { file, from: result, to: original }
    await check(root, file, change.from)
    if (!original?.equals(result)) changes.push(change)
  }
  if (backup && backup.length !== journal.assets.length) throw new Error("missing backup")
  const assets: Buffer[] = []
  for (const [index, { file, sha, size }] of journal.assets.entries()) {
    if (backup) await check(root, file, null)
    const bytes = backup ? decode(backup[index]!) : await Files.read(root, file, size)
    if (bytes.length !== size || Files.digest(bytes) !== sha) throw new Error("changed asset")
    assets.push(bytes)
    changes.push(backup ? { file, from: null, to: bytes } : { file, from: bytes, to: null })
  }
  return { changes: backup ? changes.reverse() : changes, assets }
}

interface Held {
  readonly change: Change
  readonly original?: Stats
  readonly directory: string
  readonly saved: string
  readonly staged: string
  prepared?: Stats
  moved?: boolean
  published?: boolean
}

function same(expected: Stats, entry?: Stats, links = 1) {
  return entry?.isFile() && entry.nlink === links && expected.dev === entry.dev && expected.ino === entry.ino
}

async function prepare(root: string, change: Change, held: Held[]) {
  const { file, from, to } = change
  const destination = path.join(root, file)
  const original = await check(root, file, from)
  const directory = await fs.mkdtemp(path.join(path.dirname(destination), "efp-undo-"))
  const relative = path.relative(root, directory).split(path.sep).join("/")
  const item: Held = { change, original, directory, saved: relative + "/original", staged: relative + "/output" }
  held.push(item)
  if (!Files.safeRelative(item.saved)) throw new Error("invalid recovery path")
  await parent(root, item.staged)
  // Prepare and sync every output before moving even the first original. Never fill a live path piecemeal.
  const staged = path.join(root, item.staged)
  const handle = await fs.open(staged, "wx", original ? original.mode & 0o777 : 0o600)
  try {
    item.prepared = await handle.stat()
    if (!same(item.prepared, await stat(staged)) || path.relative(staged, await fs.realpath(staged)))
      throw new Error("replaced staging file")
    if (to) await handle.writeFile(to)
    await handle.sync()
  } finally {
    await handle.close()
  }
  // Probe this volume's no-clobber publication primitive before taking an original out of service.
  const probe = path.join(directory, "probe")
  await fs.link(staged, probe)
  if (!same(item.prepared, await stat(probe), 2)) throw new RecoveryRequired()
  await fs.unlink(probe)
  if (!same(item.prepared, await check(root, item.staged, to ?? Buffer.alloc(0))))
    throw new Error("changed staging file")
}

async function publish(root: string, source: string, destination: string, owner: Stats, bytes: Buffer) {
  if (!same(owner, await check(root, source, bytes))) throw new RecoveryRequired()
  await check(root, destination, null)
  const from = path.join(root, source)
  const to = path.join(root, destination)
  // Only link our own verified staging file. Unlike rename(), link() cannot replace a concurrently created entry.
  await fs.link(from, to)
  if (!same(owner, await stat(from), 2) || !same(owner, await stat(to), 2)) throw new RecoveryRequired()
  await fs.unlink(from)
}

async function install(root: string, item: Held) {
  const { change: { file, from, to }, original, prepared, saved, staged } = item
  const existing = await check(root, file, from)
  if (original) {
    if (!same(original, existing)) throw new Error("changed before move")
    await check(root, saved, null)
    await fs.rename(path.join(root, file), path.join(root, saved))
    item.moved = true
    if (!same(original, await check(root, saved, from))) throw new Error("replaced original")
  }
  if (to && prepared) {
    await publish(root, staged, file, prepared, to)
    item.published = true
  }
}

async function release(root: string, item: Held, restore: boolean) {
  const { change: { file, from, to }, original, prepared, saved, staged, directory } = item
  if (restore && item.published && prepared) {
    if (!same(prepared, await check(root, file, to))) throw new RecoveryRequired()
    await check(root, staged, null)
    await fs.rename(path.join(root, file), path.join(root, staged))
    item.published = false
  }
  if (item.moved && original && from) {
    if (restore) await publish(root, saved, file, original, from)
    else {
      if (!same(original, await check(root, saved, from))) throw new RecoveryRequired()
      await fs.unlink(path.join(root, saved))
    }
  }
  if (prepared && !item.published) {
    await parent(root, staged)
    const tmp = path.join(root, staged)
    if (!same(prepared, await stat(tmp))) throw new RecoveryRequired()
    await fs.unlink(tmp)
  }
  await fs.rmdir(directory)
}

async function releaseAll(root: string, held: Held[], restore: boolean) {
  let failed = false
  for (const item of held.toReversed()) {
    try {
      await release(root, item, restore)
    } catch {
      // Preserve the saved file on any conflict. Other entries still need compensation.
      failed = true
    }
  }
  if (failed) throw new RecoveryRequired()
}

export async function apply(root: string, changes: readonly Change[]) {
  const held: Held[] = []
  try {
    for (const change of changes) await prepare(root, change, held)
    for (const item of held) await install(root, item)
    for (const { change, published, prepared } of held) {
      const current = await check(root, change.file, change.to)
      if (published && (!prepared || !same(prepared, current))) throw new Error("replaced output")
    }
    return (restore: boolean) => releaseAll(root, held, restore)
  } catch (error) {
    await releaseAll(root, held, true)
    throw error
  }
}
