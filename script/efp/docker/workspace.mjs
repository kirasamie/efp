import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, open, readdir, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

/** Preserve case-sensitive directory names. Never collapse parent components across a potential symlink. */
function sourcePath(path) {
  if (typeof path !== "string" || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path)) throw new Error()
  const drive = /^[a-z]:[\\/]/i.test(path)
  const value = drive ? path[0].toUpperCase() + path.slice(1).replaceAll("\\", "/") : path
  const root = drive ? 3 : 1
  const text = value.replace(/\/+$/, "")
  const parts = text.slice(root).split("/")
  if (
    (!drive && !text.startsWith("/")) ||
    text.includes("\\") ||
    parts.some((part) => !part || part === "." || part === "..")
  )
    throw new Error()
  return text
}

/** Docker Desktop may present a Windows drive to the engine under its Linux mount prefix. */
export function sameSource(declared, mounted) {
  const expected = sourcePath(declared)
  if (typeof mounted !== "string") return false
  if (/^[A-Z]:\//.test(expected)) {
    const drive = mounted.match(/^\/(?:run\/desktop\/mnt\/host|host_mnt)\/([a-z])\/(.+)$/i)
    if (drive) return sourcePath(drive[1] + ":/" + drive[2]) === expected
  }
  return sourcePath(mounted) === expected
}

const marker = ".efp-workspace-v1"
const pending = /^\.efp-workspace-v1-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const missing = (error) => {
  if (error.code !== "ENOENT") throw error
}

/** Recover a crash between publishing the hard link and unlinking its staging name. */
async function recover(root, file, current) {
  for (const name of await readdir(root)) {
    if (!pending.test(name)) continue
    const path = join(root, name)
    const entry = await lstat(path, { bigint: true }).catch(missing)
    if (!entry?.isFile() || entry.dev !== current.dev || entry.ino !== current.ino || entry.nlink !== 2n) continue
    await unlink(path).catch(missing)
    break
  }
  if ((await file.stat()).nlink !== 1) throw new Error()
}

async function existing(path) {
  const entry = await lstat(path, { bigint: true }).catch(missing)
  if (!entry) return
  if (!entry.isFile() || entry.size !== 65n || entry.nlink > 2n) throw new Error()
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const current = await file.stat({ bigint: true })
    if (current.dev !== entry.dev || current.ino !== entry.ino || current.size !== entry.size) throw new Error()
    const bytes = Buffer.alloc(66)
    if ((await file.read(bytes)).bytesRead !== 65) throw new Error()
    const value = bytes.toString("utf8", 0, 65)
    if (!/^[a-f0-9]{64}\n$/.test(value)) throw new Error()
    if (current.nlink === 2n) await recover(dirname(path), file, current)
    else if (current.nlink !== 1n) throw new Error()
    return value
  } finally {
    await file.close()
  }
}

export function workspaceId(service, source) {
  if (!["web", "workflow"].includes(service)) throw new Error()
  const kind = source === undefined ? ["volume"] : ["bind", sourcePath(source)]
  // The project name intentionally stays out of the identity so a four-volume backup remains portable.
  return createHash("sha256")
    .update(JSON.stringify(["efp-workspace", 1, service, ...kind]))
    .digest("hex")
}

/** Run before either service opens its database, starts a project command or listens for operator input. */
export async function bindWorkspace(root, service, source, adopt = false) {
  if (!(await lstat(root)).isDirectory()) throw new Error()
  const expected = workspaceId(service, source) + "\n"
  const path = join(root, marker)
  const prior = await existing(path)
  if (prior) return prior === expected ? "matched" : "mismatch"

  // The only file written by the image to a new data volume is an empty .efp sentinel.
  if (!adopt) {
    for (const name of await readdir(root)) {
      if (name !== ".efp") return "legacy"
      const sentinel = await lstat(join(root, name))
      if (!sentinel.isFile() || sentinel.size !== 0 || sentinel.nlink !== 1) return "legacy"
    }
  }
  const temp = join(root, marker + "-" + randomUUID())
  await writeFile(temp, expected, { flag: "wx", mode: 0o600, flush: true })
  try {
    // Publish a complete record without ever overwriting another launch's selection.
    await link(temp, path).catch((error) => {
      if (error.code !== "EEXIST") throw error
    })
  } finally {
    await unlink(temp).catch(missing)
  }
  return (await existing(path)) === expected ? "bound" : "mismatch"
}
