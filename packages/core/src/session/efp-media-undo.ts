import path from "node:path"
import { and, desc, eq, gt, notInArray, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { FileSystem } from "@opencode/schema/filesystem"
import { isStagedMediaRevert } from "@opencode/schema/session-revert"
import type { FileDiff } from "@opencode/schema/file-diff"
import type { App } from "../app.js"
import type { Bus } from "../bus.js"
import type { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileMutation } from "../file-mutation.js"
import { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"
import { Session } from "../session.js"
import { Snapshot } from "../snapshot.js"
import * as Files from "../tool/efp-media-files.js"
import * as Local from "./efp-media-undo-files.js"
import * as Journal from "./efp-media-undo-journal.js"
import { SessionEvent } from "./event.js"
import { BusyError } from "./error.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "./sql.js"

export const makeAssetSaver = Effect.gen(function* () {
  return Journal.saver(yield* KV.Service)
})

export const makeCodeRecorder = Effect.fnUntraced(function* (ctx: Context, name: string) {
  if (ctx.app.channel !== "efp" || ctx.location.workspaceID) return
  const root = Files.projectRoot(ctx.location.directory)
  if (!root) return
  const sessions = Option.getOrUndefined(yield* Effect.serviceOption(Session.Service))
  const kv = Option.getOrUndefined(yield* Effect.serviceOption(KV.Service))
  if (!sessions || !kv) return
  return Journal.recorder(kv, root, name, (sessionID) =>
    sessions.messagesWithRefs({ sessionID, type: "user", order: "desc", limit: 1 }).pipe(
      Effect.map((messages) => messages[0]?.id),
      Effect.orElseSucceed(() => undefined),
    ),
  )
})

type DB = Database.Interface["db"]
type Plan = {
  readonly session: SessionSchema.Info
  readonly messageID: SessionMessage.ID
  readonly redo: boolean
  readonly files?: boolean
  readonly boundary: { readonly seq: number; readonly type: SessionMessage.Type }
  readonly messages: readonly SessionMessage.Assistant[]
}

export const enabled = (app: App.Info) => app.channel === "efp" || app.requireVerifiedMediaRevert === true
export const unavailable = () => new Snapshot.Error({ operation: "restore", message: "EFP_MEDIA_UNAVAILABLE" })
const failure = (cause: unknown) => new Snapshot.Error({
  operation: "restore",
  message: cause instanceof Local.RecoveryRequired ? "EFP_MEDIA_RECOVERY" : "EFP_MEDIA_CHANGED",
})
const readOnly = new Set(["read", "glob", "grep", "question", "websearch", "webfetch", "todowrite", "skill"])
const reserved = (file: string) => /^assets[\\/]efp[\\/]/i.test(file)

function matches(input: Plan, journal: Journal.Journal) {
  const paths = new Set([...journal.assets, ...journal.code].map(({ file }) => Journal.pathID(file)))
  const pending = new Set(journal.calls.map(({ message, name, id }) => JSON.stringify([message, name, id])))
  if (pending.size !== journal.calls.length || input.boundary.type !== "user" || journal.user !== input.messageID)
    return false
  let media = 0
  for (const message of input.messages) {
    if (!message.time.completed) return false
    for (const file of message.snapshot?.files ?? [])
      if (!paths.has(Journal.pathID(file.replaceAll("\\", "/")))) return false
    for (const part of message.content) {
      if (part.type !== "tool" || readOnly.has(part.name)) continue
      if (part.state.status !== "completed" || !pending.delete(JSON.stringify([message.id, part.name, part.id])))
        return false
      if (part.name === "efp_project_image") media++
    }
  }
  return pending.size === 0 && media === journal.assets.length
}

const current = Effect.fnUntraced(function* (db: DB, input: Pick<Plan, "session" | "redo" | "messageID" | "boundary">) {
  const id = input.session.id
  const row = yield* db.select({ directory: SessionTable.directory, revert: SessionTable.revert })
    .from(SessionTable).where(eq(SessionTable.id, id)).get().pipe(Effect.orDie)
  if (!row || row.directory !== input.session.location.directory ||
    (input.redo ? row.revert?.messageID !== input.messageID : !!row.revert)) return false
  const later = yield* db.select({ id: SessionMessageTable.id }).from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, id), gt(SessionMessageTable.seq, input.boundary.seq),
      notInArray(SessionMessageTable.type, ["assistant", "idle"])))
    .limit(1).get().pipe(Effect.orDie)
  if (later) return false
  const queued = yield* db.select({ id: SessionInboxTable.id }).from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, id)).limit(1).get().pipe(Effect.orDie)
  return !queued
})

const load = (db: DB, key: string, limit: number) =>
  db.select({ value: KVTable.value }).from(KVTable)
    .where(and(eq(KVTable.key, key), sql`length(${KVTable.value}) <= ${limit}`))
    .get().pipe(Effect.orDie, Effect.map((entry) => entry?.value))

const Backup = Schema.Struct({ proof: Schema.String, assets: Schema.Array(Schema.String) })
const decodeBackup = Schema.decodeUnknownOption(Backup)
const revision = (db: DB, sessionID: SessionSchema.ID) =>
  db.select({ seq: SessionMessageTable.seq }).from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID)).orderBy(desc(SessionMessageTable.seq))
    .limit(1).get().pipe(Effect.orDie, Effect.map((entry) => entry?.seq))

function proof(journal: Journal.Journal, seq: number, files: readonly FileDiff.Info[]) {
  return Files.digest(JSON.stringify([journal, seq, files.map(({ file, status }) => [file, status])]))
}

/** Recheck the local stage receipt before truncating history, also for prompt and compaction admission. */
export const commit = Effect.fn("EfpMediaUndo.commit")(function* (
  db: DB,
  session: SessionSchema.Info,
  strict: boolean,
  publish: Effect.Effect<void>,
) {
  const { id: sessionID, revert } = session
  if (!strict && !isStagedMediaRevert(revert)) return yield* publish
  const blocked = new BusyError({ sessionID })
  const root = Files.projectRoot(session.location.directory)
  if (!root || !revert?.files || revert.snapshot || session.parentID || session.location.workspaceID) return yield* blocked
  const files = revert.files
  const id = Journal.key(sessionID)
  return yield* Effect.gen(function* () {
    const journal = Journal.parse(yield* load(db, id, 8_000_000))
    if (!journal || journal.user !== revert.messageID || journal.root !== Journal.rootID(root)) return yield* blocked
    const boundary = yield* db.select({ type: SessionMessageTable.type, seq: SessionMessageTable.seq })
      .from(SessionMessageTable).where(and(eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.id, revert.messageID))).get().pipe(Effect.orDie)
    if (boundary?.type !== "user" ||
        !(yield* current(db, { session, messageID: revert.messageID, boundary, redo: true }))) return yield* blocked
    const seq = yield* revision(db, sessionID)
    const saved = yield* db.select({ proof: sql<string>`json_extract(${KVTable.value}, '$.proof')` })
      .from(KVTable).where(eq(KVTable.key, Journal.backupKey(sessionID))).get().pipe(Effect.orDie)
    if (seq === undefined || saved?.proof !== proof(journal, seq, files)) return yield* blocked
    yield* publish
  }).pipe(Journal.locks.withLock(id))
})

function diff(change: Local.Change): FileDiff.Info {
  // Do not publish backup content or private source through the session event stream.
  return { file: change.file, additions: 0, deletions: 0, patch: "",
    status: !change.to ? "deleted" : !change.from ? "added" : "modified" }
}

/** An untrusted transcript may veto an operation, never authorize one or supply file paths. */
export const restore = Effect.fn("EfpMediaUndo.restore")(function* (
  db: DB,
  bus: Bus.Interface,
  app: App.Info,
  input: Plan,
) {
  const { session, messageID, redo, messages } = input
  const sessionID = session.id
  const media = messages.some((message) =>
    message.content.some((part) => part.type === "tool" && part.name === "efp_project_image") ||
    message.snapshot?.files?.some(reserved))
  if (!app.requireVerifiedMediaRevert && !media && !session.revert?.files?.some((entry) => reserved(entry.file))) return
  const environment = yield* Environment.Service
  const root = Files.projectRoot(session.location.directory)
  if (!media || !root || !environment.local || environment.id !== Environment.localID ||
      session.parentID || session.location.workspaceID || input.files === false ||
      (redo ? !session.revert || session.revert.snapshot : session.revert)) return yield* unavailable()
  const id = Journal.key(sessionID)
  const journal = Journal.parse(yield* load(db, id, 8_000_000))
  if (!journal || journal.root !== Journal.rootID(root) || !matches(input, journal)) return yield* unavailable()
  const backupKey = Journal.backupKey(sessionID)
  const mutation = yield* FileMutation.Service
  const paths = [...journal.code, ...journal.assets].map(({ file }) => path.join(root, file))
  return yield* Effect.gen(function* () {
    if (!(yield* current(db, input))) return yield* unavailable()
    const seq = yield* revision(db, sessionID)
    if (seq === undefined) return yield* unavailable()
    const saved = redo ? yield* load(db, backupKey, Math.ceil(Journal.maxAssets * 4 / 3) + 1024) : undefined
    const backup = Option.getOrUndefined(decodeBackup(saved))
    if (redo && (!backup || !session.revert?.files || backup.proof !== proof(journal, seq, session.revert.files)))
      return yield* unavailable()
    const { changes, assets } = yield* Effect.tryPromise({ try: () => Local.plan(root, journal, backup?.assets), catch: failure })
    const revert = { messageID, files: changes.map(diff) }
    if (!redo) {
      const value = { proof: proof(journal, seq, revert.files), assets: assets.map((bytes) => bytes.toString("base64")) }
      yield* db.insert(KVTable).values({ key: backupKey, value })
        .onConflictDoUpdate({ target: KVTable.key, set: { value, time_updated: Date.now() } })
        .run().pipe(Effect.mapError(() => unavailable()))
    }
    const release = yield* Effect.tryPromise({ try: () => Local.apply(root, changes), catch: failure })
    yield* Effect.gen(function* () {
      if (!(yield* current(db, input)) || (yield* revision(db, sessionID)) !== seq) return yield* unavailable()
      if (redo) yield* bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID })
      else yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert })
    }).pipe(Effect.onError(() => Effect.promise(() => release(true))))
    yield* Effect.tryPromise({ try: () => release(false), catch: failure })
    for (const change of changes) {
      yield* bus.publish(FileSystem.Event.Changed, {
        file: path.join(root, change.file),
        event: !change.to ? "unlink" : !change.from ? "add" : "change",
      }, { location: session.location })
    }
    if (redo) yield* db.delete(KVTable).where(eq(KVTable.key, backupKey)).run().pipe(Effect.orDie)
    return revert
  }).pipe(
    Effect.uninterruptible,
    Journal.locks.withLock(id),
    mutation.withLock(paths),
    Effect.catchTag("Environment.Failed", () => Effect.fail(unavailable())),
  )
})
