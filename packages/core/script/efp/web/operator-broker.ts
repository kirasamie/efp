import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect, Exit, Option, Redacted, Schema, Scope } from "effect"
import { openProviderBroker } from "../../../../desktop/src/main/efp-provider/broker"
import { protectCompletionResponse } from "../../../../desktop/src/main/efp-provider/broker-response"
import { budgetedChat, type CompletionFailure } from "../../../../desktop/src/main/efp-provider/budget"
import { BudgetBlock, budgetLedger, withProviderTransaction, type BudgetContext } from "../../../../desktop/src/main/efp-provider/budget-ledger"
import { completionHeaders } from "../../../../desktop/src/main/efp-provider/transport"
import type { OperatorChat } from "./operator-profile"
import { databasePath } from "./migration/profile"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))

function invalid(): never {
  throw new Error("Invalid Web spending history. Restore the complete Web profile and its SQLite data.")
}

/** Check the profile before starting Core and again before opening its database. */
function inspect(home: string, ready = false) {
  const file = databasePath(home)
  const marker = join(home, "chat-budget-v1")
  if (lstatSync(join(home, "chat-budget"), { throwIfNoEntry: false })) invalid()
  const binding = lstatSync(marker, { throwIfNoEntry: false })
  if (binding && (!binding.isFile() || binding.size !== 36 || binding.nlink !== 1)) invalid()
  for (const dir of [dirname(dirname(file)), dirname(file)]) {
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (info ? !info.isDirectory() : binding || ready) invalid()
  }
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const info = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (info && (!info.isFile() || info.nlink !== 1)) invalid()
    if (!suffix && (binding || ready) && !info?.size) invalid()
  }
  return { file, marker, binding }
}

/** The ledger is append-only. A missing row must not refund part of a chat that still has other charges. */
function verifyAdmissions(db: DatabaseSync) {
  const trigger = db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='_efp_budget_record'").get()
  const columns = db.prepare("PRAGMA table_info(_efp_budget_identity)").all().map(row => row.name)
  // The first operator preview had only the profile ID. Adopt its checked history once, before serving.
  if (columns.join(",") === "version,id" && !trigger) {
    db.exec(`ALTER TABLE _efp_budget_identity ADD COLUMN admitted INTEGER NOT NULL DEFAULT 0;
      UPDATE _efp_budget_identity SET admitted = (SELECT COUNT(*) FROM _efp_budget_requests);
      CREATE TRIGGER _efp_budget_record AFTER INSERT ON _efp_budget_requests BEGIN
        UPDATE _efp_budget_identity SET admitted = admitted + 1 WHERE version = 1;
      END`)
    return
  }
  if (!trigger || !db.prepare(`SELECT 1 FROM _efp_budget_identity
      WHERE version=1 AND admitted=(SELECT COUNT(*) FROM _efp_budget_requests)`).get()) invalid()
}

/** The budget follows the history in the same SQLite snapshot, even after the browser marker is renewed. */
function openLedger(home: string) {
  const { file, marker, binding } = inspect(home, true)
  const db = new DatabaseSync(file)
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL")
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") invalid()
    const ledger = budgetLedger(use => use(db), "web")
    withProviderTransaction(db, () => {
      db.prepare("SELECT id FROM session_v2 LIMIT 0").all()
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name GLOB 'efp_budget_*' LIMIT 1").get()) invalid()
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE name GLOB '_efp_budget_*' AND type='table'").all()
      if (!binding && !tables.length) {
        const id = randomUUID()
        ledger.prepare()
        db.exec("CREATE TABLE _efp_budget_identity (version INTEGER PRIMARY KEY CHECK(version=1), id TEXT NOT NULL)")
        db.prepare("INSERT INTO _efp_budget_identity VALUES (1, ?)").run(id)
        verifyAdmissions(db)
        // No paid call is admitted until the marker and the transaction are both durable.
        writeFileSync(marker, id, { flag: "wx", mode: 0o600, flush: true })
        return
      }
      if (!binding || tables.length !== 3 ||
          db.prepare("SELECT id FROM _efp_budget_identity WHERE version=1").get()?.id !== readFileSync(marker, "utf8"))
        invalid()
      db.prepare("SELECT id, root, parent, label FROM _efp_budget_sessions LIMIT 0").all()
      db.prepare("SELECT id, root, owner, currency, ceiling, state, cost, input, output FROM _efp_budget_requests LIMIT 0").all()
      // Roots, children and the first hold are committed together. A partial restore must not mint a fresh limit.
      if (db.prepare(`SELECT 1 FROM _efp_budget_requests r
            LEFT JOIN _efp_budget_sessions s ON r.root=s.id
            WHERE s.id IS NULL OR s.parent IS NOT NULL OR s.id<>s.root LIMIT 1`).get() ||
          db.prepare(`SELECT 1 FROM _efp_budget_sessions s
            WHERE NOT EXISTS (SELECT 1 FROM _efp_budget_requests r WHERE r.root=s.root)
               OR (s.parent IS NULL AND s.id<>s.root) LIMIT 1`).get()) invalid()
      verifyAdmissions(db)
    })
    return { ledger, close: () => db.close() }
  } catch {
    db.close()
    return invalid()
  }
}

/** Credentials live in the supervisor only. Every dispatch requires a Core session and the current boot revision. */
export async function startOperatorBroker(home: string, chat: OperatorChat) {
  inspect(home)
  const revision = randomUUID()
  const scope = Scope.makeUnsafe()
  let db: ReturnType<typeof openLedger> | undefined
  // Only Core can initialize its schema. Never expose the gateway or admit a request before this succeeds.
  const attach = () => {
    db ??= openLedger(home)
  }
  const close = async () => {
    try {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    } finally {
      db?.close()
      db = undefined
    }
  }
  try {
    const complete = Effect.fnUntraced(function* (
      expected: string, id: string, body: string, requestSignal: AbortSignal, context?: BudgetContext,
      onDispatch?: () => void,
    ) {
      if (expected !== revision) return yield* Effect.fail("stale-profile" as const)
      if (!db) return yield* Effect.fail("budget-unavailable" as const)
      const request = Option.getOrUndefined(decode(body))
      if (request?.model !== id) return yield* Effect.fail("invalid-input" as const)
      return yield* budgetedChat(db.ledger, chat.budget, context, id, request, (body, admit) =>
        Effect.tryPromise({
          try: async signal => {
            const key = chat.key && Redacted.value(chat.key)
            const outgoing = AbortSignal.any([signal, requestSignal])
            outgoing.throwIfAborted()
            admit()
            onDispatch?.()
            const response = await globalThis.fetch(chat.endpoint, {
              method: "POST",
              headers: completionHeaders(key),
              redirect: "error",
              proxy: false,
              signal: outgoing,
              body,
            })
            return protectCompletionResponse(response, key)
          },
          catch: (error): CompletionFailure => error instanceof BudgetBlock ? error.code : "request-failed",
        }),
      )
    })
    const broker = await Effect.runPromise(openProviderBroker({ complete }).pipe(Scope.provide(scope)))
    const bootstrap = Redacted.make(JSON.stringify({
      url: broker.url, token: Redacted.value(broker.token), revision, chatOnly: true, ...chat.selection,
    }))
    const spending = () => ({
      currency: chat.budget.currency,
      limit: chat.budget.limit,
      recent: (db ?? invalid()).ledger.recent(chat.budget),
    })
    return { bootstrap, attach, spending, close }
  } catch (error) {
    await close()
    throw error
  }
}
