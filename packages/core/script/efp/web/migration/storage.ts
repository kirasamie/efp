import { migrations } from "@opencode/core/database/migration.gen"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { Database, constants } from "bun:sqlite"
import { Schema } from "effect"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { lstatSync, mkdirSync, realpathSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { webChannel } from "../release"
import { webProfile } from "./profile"

/** The only information safe to print on failure, without paths, SQLite details or chat text. */
export class Blocked extends Schema.TaggedError<Blocked>()("MigrationBlocked", { message: Schema.String }) {}

/** Keep CLI diagnostics independent of exceptions from the filesystem and the private server. */
export function requireSafe(value: unknown, message: string): asserts value {
  if (!value) throw new Blocked({ message })
}

/** Only an absolute local path with no link or alias is eligible for a profile operation. */
function canonical(input: string) {
  requireSafe(
    process.platform === "win32" &&
      /^[a-z]:[\\/]/i.test(input) &&
      !input
        .slice(3)
        .split(/[\\/]/)
        .some((part) => /[. ]$|[:\x00-\x1f]/.test(part)),
    "Укажите полный локальный путь к папке проекта в Windows.",
  )
  const real = realpathSync(input)
  requireSafe(!path.relative(real, input), "Путь не должен проходить через ссылку или точку подключения.")
  return real
}

function contains(parent: string, child: string) {
  const relative = path.relative(parent, child)
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)
}

/** Reuse the gateway's identity without creating or migrating either profile. */
export function profiles(directory: string) {
  const root = canonical(directory)
  const { home, scope } = webProfile(root)
  requireSafe(
    path.dirname(root) !== root &&
      lstatSync(root).isDirectory() &&
      ![webChannel, home].some((entry) => contains(entry, root) || contains(root, entry)),
    "Выберите папку проекта отдельно от профиля и поставки Web.",
  )
  requireSafe(lstatSync(canonical(home)).isDirectory(), "Откройте и закройте общий проект перед переносом.")
  return { root, home, scope, target: databasePath(home) }
}

export type Profiles = ReturnType<typeof profiles>

/** Rollback works independently of the Desktop profile, even if it is no longer installed. */
export function desktop(profile: Profiles) {
  const app = process.env.APPDATA
  requireSafe(app, "Не найдена папка данных Desktop.")
  const source = canonical(path.join(app, "local.efp.desktop"))
  for (const other of [profile.root, profile.home]) {
    requireSafe(!contains(source, other) && !contains(other, source), "Папки профилей и проекта должны быть раздельны.")
  }
  return databasePath(source)
}

/** Both launchers use the EFP storage channel inside their own XDG data directory. */
export function databasePath(home: string) {
  return path.join(home, "data", "opencode", "opencode-efp.db")
}

/** Do not follow links or write through files shared with another profile. */
export function file(input: string) {
  const stats = lstatSync(canonical(input), { bigint: true })
  requireSafe(stats.isFile() && stats.nlink === 1n, "Нужен обычный файл без ссылок и других имён.")
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":")
}

/** A hot rollback journal or incomplete WAL pair cannot be examined without modifying the source. */
export function revision(input: string) {
  const present = (suffix: string) => lstatSync(input + suffix, { throwIfNoEntry: false }) !== undefined
  const main = file(input)
  const wal = present("-wal") && file(input + "-wal")
  const shm = present("-shm") && file(input + "-shm")
  requireSafe(
    !present("-journal") && Boolean(wal) === Boolean(shm),
    "Закройте EFP и проверьте целостность журнала SQLite.",
  )
  return { main, wal }
}

/** Closed WAL databases otherwise create sidecars even with mode=ro. Never ignore an existing WAL. */
export function uri(input: string, write = false) {
  const url = pathToFileURL(input)
  url.searchParams.set("mode", write ? "rw" : "ro")
  if (!revision(input).wal && !write) url.searchParams.set("immutable", "1")
  return url.href
}

const expectedJournal = migrations.map((migration) => migration.id).sort()
const expectedLinks = [
  SessionSearchIndex.linkStatements("compact").sort(),
  SessionSearchIndex.linkStatements("text").sort(),
]
const readStrings = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ value: Schema.String })))

/** Match complete migration IDs and actual SQL, including the search view used by the authorized triggers. */
export function verifySchema(db: Database) {
  const versions = readStrings(db.query("SELECT id AS value FROM main.migration ORDER BY id COLLATE BINARY").all())
  requireSafe(
    versions.length === expectedJournal.length && versions.every((row, i) => row.value === expectedJournal[i]),
    "Неизвестная версия SQLite EFP. Обновите оба профиля штатным способом.",
  )
  const links = readStrings(
    db
      .query(
        "SELECT sql AS value FROM main.sqlite_schema WHERE type = 'trigger' OR name = 'session_search_source' ORDER BY sql COLLATE BINARY",
      )
      .all(),
  )
  const tables = db
    .query(
      "SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN ('session_search', 'session_search_document')",
    )
    .all()
  requireSafe(
    (tables.length === 0 && links.length === 0) ||
      (tables.length === 2 &&
        expectedLinks.some(
          (layout) => layout.length === links.length && links.every((row, i) => row.value === layout[i]),
        )),
    "У базы EFP есть неизвестные триггеры или изменён индекс поиска. Перенос остановлен.",
  )
}

/** Read the persisted schema as-is. The regular Database layer would also import legacy credentials. */
export function open(input: string, write = false) {
  const mode = write ? constants.SQLITE_OPEN_READWRITE : constants.SQLITE_OPEN_READONLY
  const db = new Database(uri(input, write), mode | constants.SQLITE_OPEN_URI)
  try {
    db.exec(
      write
        ? "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL"
        : "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN",
    )
    if (!write) verifySchema(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** Only accept a previously initialized profile bound to one exact project directory. */
export function projectID(db: Database, root: string) {
  const rows = db.query("SELECT id FROM project WHERE worktree = ?").all(root.replaceAll("\\", "/"))
  requireSafe(rows.length === 1, "Неоднозначная привязка. Откройте корень проекта в общем профиле и закройте EFP.")
  return Schema.decodeUnknownSync(Schema.Struct({ id: Schema.NonEmptyString }))(rows[0]).id
}

/** Bind a plan or receipt to the exact snapshot it describes. */
export function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex")
}

/** Restrict this new directory to the current Windows SID before placing private data inside. */
export function archive(home: string) {
  const key = randomBytes(16).toString("hex")
  const directory = path.join(home, "history-" + key)
  mkdirSync(directory, { mode: 0o700 })
  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")
  const identity = execFileSync(path.join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
  const sid = identity.match(/"(S-1-\d+(?:-\d+)+)"\s*$/)?.[1]
  requireSafe(sid, "Не удалось определить владельца резервной копии.")
  execFileSync(path.join(system, "icacls.exe"), [directory, "/inheritance:r", "/grant:r", "*" + sid + ":(OI)(CI)F"], {
    windowsHide: true,
    stdio: "ignore",
  })
  return { key, directory: canonical(directory) }
}
