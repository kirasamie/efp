export * as SessionRevert from "./revert.js"

import { and, asc, eq, gt } from "drizzle-orm"
import { Effect, Option } from "effect"
import { App } from "../app.js"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { Instance } from "../instance/service.js"
import { RelativePath } from "../schema.js"
import { Snapshot } from "../snapshot.js"
import { SessionEvent } from "./event.js"
import { MessageNotFoundError } from "./error.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionHistory } from "./history.js"
import { SessionMessageTable } from "./sql.js"
import * as MediaUndo from "./efp-media-undo.js"

interface BoundaryInput {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
}

/** Standalone snapshot services need no App. A strict session policy survives a change of location. */
const mediaPolicy = Effect.fnUntraced(function* (owner?: App.Info) {
  if (owner?.requireVerifiedMediaRevert) return owner
  const local = Option.getOrUndefined(yield* Effect.serviceOption(App.Service))
  if (local && MediaUndo.enabled(local)) return local
  return owner && MediaUndo.enabled(owner) ? owner : undefined
})

export const stage = Effect.fn("SessionRevert.stage")(function* (input: {
  session: SessionSchema.Info
  messageID: SessionMessage.ID
  files?: boolean
}, owner?: App.Info) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const bus = yield* Bus.Service

  return yield* Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    const app = yield* mediaPolicy(owner)
    const selected = yield* plan(database.db, { sessionID: input.session.id, messageID: input.messageID }, !!app)
    if (app) {
      const restored = yield* MediaUndo.restore(database.db, bus, app, {
        ...input, boundary: selected.boundary, messages: selected.messages, redo: false,
      })
      if (restored) return restored
    }
    const original = input.session.revert?.snapshot ?? (yield* snapshot.capture())
    const next = selected.files
    const restore = new Map<RelativePath, Snapshot.ID>()
    if (original) {
      for (const file of input.session.revert?.files ?? []) restore.set(RelativePath.make(file.file), original)
    }
    if (input.files !== false) for (const [file, tree] of next) restore.set(file, tree)
    if (restore.size) yield* snapshot.restore({ files: restore })
    const paths = input.files === false ? [] : Array.from(next.keys())
    const files = original
      ? yield* snapshot.diff({ from: original, to: (yield* snapshot.capture()) ?? original, paths })
      : []
    const revert = {
      messageID: input.messageID,
      snapshot: original,
      files,
    } satisfies SessionSchema.Info["revert"]
    yield* bus.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: input.session.id,
      revert,
    })
    return revert
  }).pipe(instances.provide(input.session))
})

export const clear = Effect.fn("SessionRevert.clear")(function* (session: SessionSchema.Info, owner?: App.Info) {
  const instances = yield* Instance.Service
  const bus = yield* Bus.Service
  const database = yield* Database.Service
  yield* Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    if (!session.revert) return
    const app = yield* mediaPolicy(owner)
    if (app) {
      const messageID = session.revert.messageID
      const selected = yield* plan(database.db, { sessionID: session.id, messageID }, true).pipe(
        Effect.mapError(MediaUndo.unavailable),
      )
      const restored = yield* MediaUndo.restore(database.db, bus, app, {
        session, messageID, boundary: selected.boundary, messages: selected.messages, redo: true,
      })
      if (restored) return
    }
    const original = session.revert.snapshot
    if (original)
      yield* snapshot.restore({
        files: new Map((session.revert.files ?? []).map((file) => [RelativePath.make(file.file), original])),
      })
    yield* bus.publish(SessionEvent.RevertEvent.Cleared, {
      sessionID: session.id,
    })
  }).pipe(instances.provide(session))
})

export const commit = Effect.fn("SessionRevert.commit")(function* (
  bus: Bus.Interface,
  session: SessionSchema.Info,
  db: Database.Interface["db"],
  strict: boolean,
) {
  const publish = session.revert
    ? bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to: session.revert.messageID })
    : Effect.void
  yield* MediaUndo.commit(db, session, strict, Effect.asVoid(publish))
})

const plan = Effect.fn("SessionRevert.plan")(function* (db: Database.Interface["db"], input: BoundaryInput, inspect: boolean) {
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq, type: SessionMessageTable.type })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.messageID)))
    .get()
    .pipe(Effect.orDie)
  if (!boundary) return yield* new MessageNotFoundError(input)
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, input.sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gt(SessionMessageTable.seq, boundary.seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const files = new Map<RelativePath, Snapshot.ID>()
  const messages: SessionMessage.Assistant[] = []
  for (const row of inspect ? yield* SessionHistory.withParts(db, rows) : rows) {
    const message = SessionHistory.decodeMessageRowSync(row)
    if (message.type !== "assistant") continue
    if (inspect) messages.push(message)
    if (!message.snapshot?.start) continue
    for (const file of message.snapshot.files ?? [])
      if (!files.has(file)) files.set(file, message.snapshot.start)
  }
  return { files, messages, boundary }
})
