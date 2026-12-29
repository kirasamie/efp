import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { ProviderSpending, type ProviderBudget } from "@opencode/schema/efp-desktop-provider"
import type { WorkflowBudgetFailure } from "@opencode/schema/efp-workflow-budget"
import { scaled } from "@opencode/util/efp-budget"
import { Schema } from "effect"

export type BudgetContext = { readonly session: string; readonly parent?: string; readonly root?: string }
export type Charge = { readonly micros: number; readonly input: number; readonly output: number }
export type BudgetDatabase = <A>(use: (db: DatabaseSync) => A) => A | null
export type BudgetLedger = ReturnType<typeof budgetLedger>

/** The only ledger diagnostics that may reach the local broker. */
export class BudgetBlock extends Error {
  constructor(readonly code: WorkflowBudgetFailure) {
    super(code)
  }
}

export function budgetFailure(error: unknown): WorkflowBudgetFailure {
  return error instanceof BudgetBlock ? error.code : "budget-unavailable"
}

const receipt = Schema.decodeUnknownSync(ProviderSpending)
const validID = /^ses_[a-zA-Z0-9_-]{1,128}$/
const digest = (id: string) => createHash("sha256").update(id).digest("hex")

// Core reserves unprefixed names for its own migrations. Desktop has an existing, separate ledger.
const tableNames = {
  desktop: { sessions: "efp_budget_sessions", requests: "efp_budget_requests", index: "efp_budget_root" },
  web: { sessions: "_efp_budget_sessions", requests: "_efp_budget_requests", index: "_efp_budget_root" },
} as const
type Tables = (typeof tableNames)[keyof typeof tableNames]

/** Bind children to a previously admitted parent or to the root independently verified by Core. */
function resolveRoot(db: DatabaseSync, context: BudgetContext, tables: Tables): string {
  const { session, parent } = context
  if (!validID.test(session) || (parent !== undefined && (!validID.test(parent) || parent === session)) ||
      (context.root !== undefined && (!parent || !validID.test(context.root) || context.root === session)))
    throw new BudgetBlock("budget-history")
  const lookup = db.prepare(`SELECT root, parent FROM ${tables.sessions} WHERE id=?`)
  const id = digest(session)
  const owner = parent === undefined ? null : digest(parent)
  const trusted = context.root && resolveRoot(db, { session: context.root }, tables)
  const prior = lookup.get(id)
  if (prior) {
    if (prior.parent !== owner || typeof prior.root !== "string" || (trusted && prior.root !== trusted))
      throw new BudgetBlock("budget-history")
    return prior.root
  }
  const root = owner === null ? id : lookup.get(owner)?.root ?? trusted
  if (typeof root !== "string" || (trusted && root !== trusted)) throw new BudgetBlock("budget-history")
  db.prepare(`INSERT INTO ${tables.sessions} (id, parent, root, label) VALUES (?,?,?,?)`)
    .run(id, owner, root, session.slice(-12))
  return root
}

/** Native SQLite serializes the read, available-balance decision and durable reservation across brokers. */
export function withProviderTransaction<A>(db: DatabaseSync, run: () => A) {
  db.exec("BEGIN IMMEDIATE")
  try {
    const value = run()
    db.exec("COMMIT")
    return value
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

/** No request body or credential is stored. Incomplete calls from another process stay fully reserved. */
export function budgetLedger(database: BudgetDatabase, store: "desktop" | "web" = "desktop") {
  const tables = store === "web" ? tableNames.web : tableNames.desktop
  const owner = randomUUID()
  let writeFailed = false
  const use = <A>(run: (db: DatabaseSync) => A) => {
    const value = database(run)
    if (value === null) throw new BudgetBlock("budget-unavailable")
    return value
  }
  const prepare = () => use(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS ${tables.sessions} (
      id TEXT PRIMARY KEY, parent TEXT, root TEXT NOT NULL, label TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${tables.requests} (
      id TEXT PRIMARY KEY, root TEXT NOT NULL, owner TEXT NOT NULL, currency TEXT NOT NULL,
      ceiling INTEGER NOT NULL CHECK(ceiling >= 0),
      state TEXT NOT NULL CHECK(state IN ('pending','settled','uncertain')),
      cost INTEGER NOT NULL DEFAULT 0, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS ${tables.index} ON ${tables.requests}(root)`)
    return true
  })

  function summary(db: DatabaseSync, root: string, policy: ProviderBudget) {
    const totals = db.prepare(`SELECT s.label AS session, MIN(r.currency) AS currency,
      MAX(r.currency) AS lastCurrency, COUNT(*) AS requests, SUM(r.cost) AS calculated,
      SUM(r.input) AS input, SUM(r.output) AS output,
      SUM(CASE WHEN r.state = 'settled' THEN 0 ELSE r.ceiling END) AS reserved,
      MAX(CASE WHEN r.state='uncertain' OR (r.state='pending' AND r.owner<>?) THEN 1 ELSE 0 END) AS uncertain
      FROM ${tables.requests} r JOIN ${tables.sessions} s ON r.root=s.id
      WHERE r.root=? GROUP BY r.root, s.label`).get(owner, root)
    if (!totals) return
    const limit = scaled(policy.limit, 1_000_000)
    if (totals.currency !== totals.lastCurrency || typeof totals.calculated !== "number" || typeof totals.reserved !== "number")
      throw new BudgetBlock("budget-history")
    const compatible = totals.currency === policy.currency
    return receipt({
      session: totals.session, currency: totals.currency, limitMicros: compatible ? limit : 0,
      calculatedMicros: totals.calculated, reservedMicros: totals.reserved, inputTokens: totals.input,
      outputTokens: totals.output, requests: totals.requests,
      remainingMicros: compatible ? Math.max(0, limit - totals.calculated - totals.reserved) : 0,
      uncertain: totals.uncertain !== 0,
    })
  }

  const recent = (policy: ProviderBudget) => use(db => {
    const rows = db.prepare(`SELECT root FROM ${tables.requests} GROUP BY root ORDER BY MAX(rowid) DESC LIMIT 8`).all()
    return rows.map(row => {
      if (typeof row.root !== "string") throw new BudgetBlock("budget-history")
      const total = summary(db, row.root, policy)
      if (!total) throw new BudgetBlock("budget-history")
      return total
    })
  })

  function reserve(context: BudgetContext, policy: ProviderBudget, ceiling: number) {
    if (writeFailed) throw new BudgetBlock("budget-unavailable")
    if (!Number.isSafeInteger(ceiling) || ceiling < 0) throw new BudgetBlock("budget-pricing")
    const id = randomUUID()
    use(db => withProviderTransaction(db, () => {
      const root = resolveRoot(db, context, tables)
      const prior = summary(db, root, policy)
      if (prior && prior.currency !== policy.currency) throw new BudgetBlock("budget-history")
      if (prior?.uncertain) throw new BudgetBlock("budget-unknown")
      if (ceiling > (prior?.remainingMicros ?? scaled(policy.limit, 1_000_000)))
        throw new BudgetBlock("budget-exhausted")
      db.prepare(`INSERT INTO ${tables.requests} (id, root, owner, currency, ceiling, state)
        VALUES (?, ?, ?, ?, ?, 'pending')`).run(id, root, owner, policy.currency, ceiling)
      return true
    }))

    /** Finalization is idempotent on scope exit and never refunds an unconfirmed dispatch. */
    let done: "settled" | "uncertain" | undefined
    const finish = (charge?: Charge, record?: (db: DatabaseSync) => void) => {
      // Vault encryption can finish after the caller was interrupted. Only a verified video ticket
      // may resolve this exact owner's uncertain reservation, in the same commit as the ticket itself.
      if (done && !(done === "uncertain" && record)) return
      const valid = charge && [charge.micros, charge.input, charge.output].every(value => Number.isSafeInteger(value) && value >= 0)
      const settled = charge && valid && charge.micros <= ceiling ? charge : undefined
      // If the write fails, this owner must not issue another reservation against stale state.
      try {
        use(db => withProviderTransaction(db, () => {
          if (record && !settled) throw new BudgetBlock("budget-unknown")
          const updated = db.prepare(`UPDATE ${tables.requests} SET state=?, cost=?, input=?, output=?
            WHERE id=? AND owner=? AND state=?`).run(settled ? "settled" : "uncertain",
            settled?.micros ?? 0, settled?.input ?? 0, settled?.output ?? 0, id, owner, done ?? "pending")
          if (updated.changes !== 1) throw new BudgetBlock("budget-unavailable")
          record?.(db)
          return true
        }))
      } catch {
        writeFailed = true
        throw new BudgetBlock("budget-unavailable")
      }
      done = settled ? "settled" : "uncertain"
    }
    return { finish }
  }

  return { prepare, reserve, recent }
}
