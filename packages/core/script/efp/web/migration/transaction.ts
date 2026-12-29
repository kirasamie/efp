import type { Database } from "bun:sqlite"
import { Schema } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { history, SessionID } from "./history"
import {
  databasePath,
  digest,
  file,
  open,
  projectID,
  type Profiles,
  requireSafe,
  revision,
  uri,
  verifySchema,
} from "./storage"

const stale = "План устарел. Закройте оба приложения и повторите предварительный просмотр."
const changed = "После импорта изменилась переписка или появились зависимости. Откат отменён."
const conflict = "Обнаружено совпадение идентификаторов с существующими данными. Перенос остановлен."
const invalid = "Резервная копия или квитанция не соответствует проекту."
const readIDs = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: SessionID })))
const decodeReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      proof: Schema.Struct({
        scope: Schema.String,
        before: Schema.String,
        after: Schema.String,
        ids: Schema.NonEmptyArray(SessionID),
      }),
    }),
  ),
)

/** serialize() uses SQLite's consistent page image, including frames still in the WAL. */
function snapshot(db: Database) {
  const size = db.query("SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size").get()
  requireSafe(
    Schema.is(Schema.Struct({ bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 512 * 1024 * 1024 })) }))(
      size,
    ),
    "Размер целевой базы превышает лимит локальной копии в 512 МиБ.",
  )
  const bytes = db.serialize()
  requireSafe(bytes.byteLength === size.bytes, "Неполный снимок SQLite.")
  return bytes
}

/** SQLite data_version is comparable only on the same connection outside a pinned snapshot. */
const readVersion = Schema.decodeUnknownSync(Schema.Struct({ data_version: Schema.Int }))

/** Leave the source connection open until publication to detect commits made while the private CLI was staging. */
export function preview(profile: Profiles, source: string, input: Database) {
  const state = JSON.stringify(revision(source))
  const destination = JSON.stringify(revision(profile.target))
  using db = open(profile.target)
  const version = input.query("PRAGMA main.data_version")
  const expected = readVersion(version.get()).data_version
  const verifySource = () =>
    requireSafe(
      state === JSON.stringify(revision(source)) && readVersion(version.get()).data_version === expected,
      stale,
    )
  const project = projectID(db, profile.root)
  requireSafe(projectID(input, profile.root) === project, "Исходный и общий проекты не совпадают.")
  requireSafe(
    !db
      .query("SELECT 1 FROM session_v2 WHERE project_id != ? OR directory != ? OR workspace_id IS NOT NULL LIMIT 1")
      .get(project, profile.root.replaceAll("\\", "/")),
    "В общем профиле обнаружена история другой папки или рабочего пространства.",
  )
  const existing = readIDs(db.query("SELECT id FROM session_v2").all())
  const data = history(input, profile.root, project, new Set(existing.map((row) => row.id)))
  input.exec("COMMIT")
  verifySource()
  const messages = data.sessions.flatMap((session) => session.messages.map((message) => message.id))
  const ids = data.sessions.map((session) => session.info.id)
  // Queued items already own their eventual message IDs, even before delivery.
  requireSafe(
    !db
      .query(
        "SELECT 1 FROM session_message WHERE id IN (SELECT value FROM json_each(?1)) " +
          "UNION ALL SELECT 1 FROM session_inbox WHERE id IN (SELECT value FROM json_each(?1)) LIMIT 1",
      )
      .get(JSON.stringify(messages)) &&
      !db
        .query("SELECT 1 FROM event_sequence WHERE aggregate_id IN (SELECT value FROM json_each(?)) LIMIT 1")
        .get(JSON.stringify(ids)),
    conflict,
  )
  const before = digest(snapshot(db))
  requireSafe(destination === JSON.stringify(revision(profile.target)), stale)
  const id = digest(JSON.stringify([1, profile.scope, source, state, profile.target, before, project, data]))
  return { ...data, id, ids, before, verifySource, project }
}

type Plan = ReturnType<typeof preview>

/** Hash the whole imported graph, including messages, sequence reservations and later dependents. */
function fingerprint(db: Database, ids: readonly string[]) {
  const select = "(SELECT value FROM json_each(?1))"
  const rows = (sql: string) => db.query(sql).all(JSON.stringify(ids))
  const sessions = rows("SELECT * FROM session_v2 WHERE id IN " + select + " ORDER BY id")
  requireSafe(sessions.length === ids.length, changed)
  const extra = [
    "SELECT 1 FROM session_v2 WHERE (parent_id IN " +
      select +
      " OR fork_session_id IN " +
      select +
      ") AND id NOT IN " +
      select,
    "SELECT 1 FROM job WHERE session_id IN " + select + " OR child_session_id IN " + select,
    "SELECT 1 FROM session_part WHERE message_id IN (SELECT id FROM session_message WHERE session_id IN " +
      select +
      ")",
    ...[
      "automation",
      "blob_v2",
      "blob_ref",
      "instruction_entry",
      "instruction_state",
      "session_inbox",
      "session_part",
    ].map((table) => "SELECT 1 FROM " + table + " WHERE session_id IN " + select),
  ]
  requireSafe(
    extra.every((sql) => !rows(sql + " LIMIT 1").length),
    changed,
  )
  return digest(
    JSON.stringify([
      sessions,
      rows("SELECT * FROM session_message WHERE session_id IN " + select + " ORDER BY id"),
      rows("SELECT * FROM event_sequence WHERE aggregate_id IN " + select + " ORDER BY aggregate_id"),
      rows("SELECT * FROM event WHERE aggregate_id IN " + select + " ORDER BY id"),
    ]),
  )
}

/** Transfer only fresh SessionTransfer projections, never the source profile's auth, commands or replay log. */
function insert(db: Database, plan: Plan) {
  const ids = JSON.stringify(plan.ids)
  const transfer = (table: string, columns: string, key: string, count: number) => {
    const result = db
      .query(
        "INSERT INTO main." +
          table +
          " (" +
          columns +
          ") SELECT " +
          columns +
          " FROM staged." +
          table +
          " WHERE " +
          key +
          " IN (SELECT value FROM json_each(?))",
      )
      .run(ids)
    requireSafe(result.changes === count, conflict)
  }
  transfer(
    "session_v2",
    "id,project_id,parent_id,slug,directory,path,title,version,permission,time_created,time_updated,time_archived",
    "id",
    plan.ids.length,
  )
  transfer(
    "session_message",
    "id,session_id,type,seq,time_created,time_updated,data",
    "session_id",
    plan.summary.messages,
  )
  transfer("event_sequence", "aggregate_id,seq", "aggregate_id", plan.ids.length)
  transfer("event", "id,aggregate_id,seq,created,type,data", "aggregate_id", plan.ids.length)
}

/** Hold the target writer lock from the fresh-plan comparison through backup verification and publication. */
export function commit(profile: Profiles, plan: Plan, directory: string, key: string) {
  using db = open(profile.target, true)
  db.query("ATTACH DATABASE ? AS staged").run(uri(databasePath(join(directory, "stage"))))
  return db
    .transaction(() => {
      verifySchema(db)
      plan.verifySource()
      const image = snapshot(db)
      requireSafe(digest(image) === plan.before && projectID(db, profile.root) === plan.project, stale)
      const backup = join(directory, "before.db")
      writeFileSync(backup, image, { mode: 0o600, flag: "wx", flush: true })
      requireSafe(digest(readFileSync(backup)) === plan.before, invalid)
      using copy = open(backup)
      requireSafe(
        Schema.is(Schema.Struct({ quick_check: Schema.Literal("ok") }))(copy.query("PRAGMA quick_check").get()),
        invalid,
      )
      plan.verifySource()
      insert(db, plan)
      requireSafe(!db.query("PRAGMA main.foreign_key_check").get(), invalid)
      const proof = { scope: profile.scope, before: plan.before, after: fingerprint(db, plan.ids), ids: plan.ids }
      const id = key + "-" + digest(JSON.stringify(proof))
      writeFileSync(join(directory, "receipt.json"), JSON.stringify({ id, proof }), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      })
      plan.verifySource()
      return id
    })
    .immediate()
}

/** Undo just this batch. Never replace the database or import anything from a backup. */
export function rollback(profile: Profiles, id: string) {
  const directory = join(profile.home, "history-" + id.slice(0, 32))
  const receipt = join(directory, "receipt.json")
  const backup = join(directory, "before.db")
  file(receipt)
  file(backup)
  const record = decodeReceipt(readFileSync(receipt, "utf8"))
  const proof = record.proof
  requireSafe(
    id === record.id &&
      digest(JSON.stringify(proof)) === id.slice(33) &&
      proof.scope === profile.scope &&
      digest(readFileSync(backup)) === proof.before,
    invalid,
  )
  using copy = open(backup)
  const ids = JSON.stringify(proof.ids)
  const where = " IN (SELECT value FROM json_each(?))"
  requireSafe(!copy.query("SELECT 1 FROM session_v2 WHERE id" + where).get(ids), invalid)
  using db = open(profile.target, true)
  return db
    .transaction(() => {
      verifySchema(db)
      requireSafe(projectID(db, profile.root) === projectID(copy, profile.root), invalid)
      requireSafe(fingerprint(db, proof.ids) === proof.after, changed)
      const sequences = db.query("DELETE FROM event_sequence WHERE aggregate_id" + where).run(ids)
      const sessions = db.query("DELETE FROM session_v2 WHERE id" + where).run(ids)
      requireSafe(sessions.changes === proof.ids.length && sequences.changes === proof.ids.length, changed)
      requireSafe(!db.query("PRAGMA main.foreign_key_check").get(), changed)
      return sessions.changes
    })
    .immediate()
}
