import path from "node:path"
import { inArray } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import type { FileAccess } from "../file-access.js"
import type { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"
import * as Files from "../tool/efp-media-files.js"

// Private to this profile. Neither session export nor the model's tool results contain these entries.
export const key = (sessionID: string) => "efp-media-undo:v1:" + Files.digest(sessionID)
export const backupKey = (sessionID: string) => key(sessionID) + ":redo"
export const forget = (db: Database.Interface["db"], id: string) =>
  db.delete(KVTable).where(inArray(KVTable.key, [key(id), backupKey(id)])).run().pipe(Effect.orDie)

export const locks = KeyedMutex.makeUnsafe<string>()
export const maxCode = 1_048_576
export const maxAssets = Files.videoLimit + Files.imageLimit
const maxText = 4 * maxCode
const maxFiles = 16
const maxCalls = 32
export const assetName = /^assets\/efp\/[a-f0-9]{32}\.(?:png|jpg|webp|mp4)$/
export const rootID = (root: string) => Files.digest(process.platform === "win32" ? root.toLowerCase() : root)
export const pathID = (file: string) => process.platform === "linux" ? file : file.toLowerCase()
export const codeName = (file: string) =>
  Files.safeRelative(file) && !/^assets\/efp\//i.test(file) && !/(?:^|\/)node_modules\//i.test(file)

const Call = Schema.Struct({ message: Schema.String, id: Schema.String, name: Schema.String })
const Asset = Schema.Struct({ file: Schema.String, sha: Schema.String, size: Schema.Number })
const Text = Schema.Struct({ file: Schema.String, before: Schema.NullOr(Schema.String), after: Schema.String })
const Journal = Schema.Struct({
  root: Schema.String,
  user: Schema.String,
  calls: Schema.Array(Call),
  assets: Schema.Array(Asset),
  code: Schema.Array(Text),
})
export type Journal = typeof Journal.Type
type Recorded = typeof Text.Type

export function valid(journal: Journal) {
  const { assets, code, calls } = journal
  const files = [...assets, ...code]
  return (
    calls.length > 0 && calls.length <= maxCalls &&
    assets.length > 0 && files.length <= maxFiles &&
    new Set(files.map((item) => pathID(item.file))).size === files.length &&
    assets.every(({ file, sha, size }) => assetName.test(file) && /^[a-f0-9]{64}$/.test(sha) &&
      Number.isSafeInteger(size) && size >= 12 && size <= (file.endsWith(".mp4") ? Files.videoLimit : Files.imageLimit)) &&
    assets.reduce((sum, item) => sum + item.size, 0) <= maxAssets &&
    code.every(({ file, before, after }) => codeName(file) &&
      Buffer.byteLength(before ?? "", "base64") <= maxCode && Buffer.byteLength(after, "base64") <= maxCode) &&
    code.reduce((sum, item) => sum + Buffer.byteLength(item.before ?? "", "base64") +
      Buffer.byteLength(item.after, "base64"), 0) <= maxText
  )
}

const decode = Schema.decodeUnknownOption(Journal)
export function parse(input: unknown) {
  const journal = Option.getOrUndefined(decode(input))
  return journal && valid(journal) ? journal : undefined
}

export interface AssetInput {
  readonly root: string
  readonly userID: string
  readonly call: FileAccess.Invocation
  readonly asset: string
  readonly bytes: Buffer
  readonly sha: string
}

const invocation = (call: FileAccess.Invocation, name: string) => ({ message: call.messageID, id: call.id, name })

export function saver(kv: KV.Interface) {
  return (input: AssetInput) => {
    const { call, asset, bytes, sha, root, userID } = input
    const id = key(call.sessionID)
    const record = Effect.gen(function* () {
      const current = parse(yield* kv.get(id))
      const previous = current?.user === userID ? current : undefined
      const journal = {
        user: userID,
        root: rootID(root),
        calls: [...(previous?.calls ?? []), invocation(call, "efp_project_image")],
        assets: [...(previous?.assets ?? []), { file: asset, sha, size: bytes.length }],
        code: previous?.code ?? [],
      }
      if (!valid(journal) || (previous && previous.root !== journal.root)) return false
      yield* kv.set(id, journal)
      return true
    })
    // A paid result must survive a full journal. Only a successful exclusive create can authorize undo.
    return Effect.gen(function* () {
      const receipt = yield* Effect.tryPromise(() => Files.save(root, asset, bytes, sha))
      const undoAvailable = yield* record.pipe(locks.withLock(id), Effect.catchDefect(() => Effect.succeed(false)))
      return { receipt, undoAvailable }
    }).pipe(Effect.orElseSucceed(() => undefined))
  }
}

export interface Revision {
  readonly target: FileAccess.Target
  readonly expected: string | null
}

type Finalize = (output: (target: FileAccess.Target) => string | undefined) => Effect.Effect<void>
export type Capture = (
  call: FileAccess.Invocation,
  revisions: readonly Revision[],
) => Effect.Effect<Finalize | undefined>

/** Only called under the file tools' existing locks, after authorization. Never trust a model-supplied path. */
export function recorder(
  kv: KV.Interface,
  root: string,
  name: string,
  latest: (id: FileAccess.Invocation["sessionID"]) => Effect.Effect<string | undefined>,
): Capture {
  const scope = rootID(root)
  return (call, revisions) => Effect.gen(function* () {
    const id = key(call.sessionID)
    const journal = parse(yield* kv.get(id))
    if (!journal || journal.root !== scope || journal.user !== (yield* latest(call.sessionID))) return
    if (!revisions.length || revisions.length > maxFiles) return
    const originals = yield* Effect.tryPromise(async () => {
      const result: (Pick<Recorded, "file" | "before"> & { target: FileAccess.Target })[] = []
      let total = 0
      for (const { target, expected } of revisions) {
        const file = path.relative(root, target.absolute).split(path.sep).join("/")
        if (!target.environment.local || target.machine || target.externalDirectory || !codeName(file)) return
        const bytes = expected === null ? null : await Files.read(root, file, maxCode, 0)
        if (bytes && Files.digest(bytes) !== expected) return
        total += bytes?.length ?? 0
        if (total > maxText) return
        result.push({ target, file, before: bytes?.toString("base64") ?? null })
      }
      return result
    })
    if (!originals) return
    // Store only completed writes after formatting. An unrecorded call blocks the whole revert.
    const finalize: Finalize = (output) => Effect.gen(function* () {
      const current = parse(yield* kv.get(id))
      if (!current || current.root !== scope || current.user !== journal.user) return
      const code = new Map(current.code.map((item) => [pathID(item.file), item]))
      for (const { target, file, before } of originals) {
        const previous = code.get(pathID(file))
        if (previous && (previous.file !== file || previous.after !== before)) return
        const text = output(target)
        if (text === undefined || Buffer.byteLength(text) > maxCode) return
        const actual = yield* Effect.tryPromise(() => Files.read(root, file, maxCode, 0))
        if (!actual.equals(Buffer.from(text))) return
        code.set(pathID(file), { file, before: previous ? previous.before : before, after: actual.toString("base64") })
      }
      const updated = { ...current, calls: [...current.calls, invocation(call, name)], code: [...code.values()] }
      if (valid(updated)) yield* kv.set(id, updated)
    }).pipe(locks.withLock(id), Effect.orElseSucceed(() => undefined))
    return finalize
  }).pipe(Effect.orElseSucceed(() => undefined))
}
