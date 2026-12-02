import { SqliteClient } from "@effect/sql-sqlite-bun"
import { WorkflowRun, type StartWorkflow } from "@opencode/schema/efp-workflow"
import { Context, Data, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { mkdir, stat } from "node:fs/promises"
import { dirname } from "node:path"
import { restrictToOwner } from "../../../src/database/file-access"

/** A storage failure mapped to a generic response without exposing local database details. */
export class RunStoreError extends Data.TaggedError("EFP/RunStoreError") {}

/** Filters accepted runs by normalized text and a descending SQLite sequence. */
export interface RunPageFilter {
  readonly query: string
  readonly limit: number
  readonly before?: number
}

const StoredRun = Schema.Struct({
  ...WorkflowRun.fields,
  sequence: Schema.Int,
})

type StoredRun = typeof StoredRun.Type
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(StoredRun))

/** Drops the internal position for transport to the browser. */
export function toWorkflowRun({ sequence: _, ...run }: StoredRun): WorkflowRun {
  return run
}

/** Durable admission and lookup scoped to a server-selected worktree. */
export class RunStore extends Context.Service<
  RunStore,
  {
    /** Looks up a previously accepted idempotency key before Git reads HEAD. */
    readonly byRequest: (repoId: string, requestId: string) => Effect.Effect<StoredRun | undefined, RunStoreError>
    /** Returns the winning row even when another service instance already admitted the key. */
    readonly admit: (command: StartWorkflow, run: WorkflowRun) => Effect.Effect<StoredRun, RunStoreError>
    /** Returns one extra row to establish whether another page exists. */
    readonly list: (repoId: string, filter: RunPageFilter) => Effect.Effect<readonly StoredRun[], RunStoreError>
    /** Reads one run within the configured worktree. */
    readonly get: (repoId: string, runId: string) => Effect.Effect<StoredRun | undefined, RunStoreError>
  }
>()("EFP/RunStore") {}

/** Normalizes Unicode searches and persists the same representation for SQLite substring matching. */
export function normalizeRunSearch(value: string) {
  return value.normalize("NFC").toLowerCase()
}

const storeError = () => new RunStoreError()

const storeLayer = Layer.effect(
  RunStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // Names are versioned so this schema can share a database with future workflow stores.
    yield* sql`
      CREATE TABLE IF NOT EXISTS efp_runs_v1 (
        seq INTEGER PRIMARY KEY,
        repo_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        branch TEXT,
        base_revision TEXT NOT NULL,
        task TEXT NOT NULL,
        search_text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        UNIQUE (repo_id, request_id)
      )
    `.pipe(Effect.mapError(storeError))
    yield* sql`
      CREATE INDEX IF NOT EXISTS efp_runs_v1_repo_seq ON efp_runs_v1 (repo_id, seq DESC)
    `.pipe(Effect.mapError(storeError))

    const projection = sql`
      seq AS sequence, repo_id AS repoId, run_id AS runId, branch,
      base_revision AS baseRevision, task, created_at AS createdAt, status
    `

    const byRequest = (repoId: string, requestId: string) =>
      sql`SELECT ${projection} FROM efp_runs_v1 WHERE repo_id = ${repoId} AND request_id = ${requestId}`.pipe(
        Effect.flatMap(decodeRows),
        Effect.map((rows) => rows[0]),
        Effect.mapError(storeError),
      )

    const admit = Effect.fn("EFP.RunStore.admit")(function* (command: StartWorkflow, run: WorkflowRun) {
      const search = normalizeRunSearch([run.task, run.branch ?? "", run.runId, run.baseRevision].join("\n"))
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            INSERT INTO efp_runs_v1 (
              repo_id, request_id, run_id, branch, base_revision, task, search_text, created_at, status
            ) VALUES (
              ${run.repoId}, ${command.requestId}, ${run.runId}, ${run.branch}, ${run.baseRevision},
              ${run.task}, ${search}, ${run.createdAt}, ${run.status}
            ) ON CONFLICT (repo_id, request_id) DO NOTHING
          `
            const row = yield* byRequest(run.repoId, command.requestId)
            if (!row) return yield* storeError()

            return row
          }),
        )
        .pipe(Effect.mapError(storeError))
    })

    const list = (repoId: string, filter: RunPageFilter) =>
      sql`
        SELECT ${projection} FROM efp_runs_v1
        WHERE repo_id = ${repoId}
        ${filter.before === undefined ? sql`` : sql`AND seq < ${filter.before}`}
        ${filter.query === "" ? sql`` : sql`AND instr(search_text, ${filter.query}) > 0`}
        ORDER BY seq DESC LIMIT ${filter.limit + 1}
      `.pipe(Effect.flatMap(decodeRows), Effect.mapError(storeError))

    const get = (repoId: string, runId: string) =>
      sql`SELECT ${projection} FROM efp_runs_v1 WHERE repo_id = ${repoId} AND run_id = ${runId}`.pipe(
        Effect.flatMap(decodeRows),
        Effect.map((rows) => rows[0]),
        Effect.mapError(storeError),
      )

    return RunStore.of({ byRequest, admit, list, get })
  }),
)

/** Opens a separate EFP database with its own lifetime and a bounded wait for concurrent writers. */
export function runStoreLayer(filename: string): Layer.Layer<RunStore, RunStoreError> {
  const database = Layer.unwrap(
    Effect.gen(function* () {
      if (filename !== ":memory:") {
        yield* Effect.tryPromise({
          try: async () => {
            await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
            // Permission hardening must never chmod a directory supplied in place of a database file.
            const existing = await stat(filename).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error
            })
            if (existing && !existing.isFile()) throw new Error("Workflow database path is not a file")
            await restrictToOwner(filename)
          },
          catch: storeError,
        })
      }

      return SqliteClient.layer({ filename, busyTimeout: "500 millis" }).pipe(
        Layer.catch(() => Layer.effect(SqlClient.SqlClient, Effect.fail(storeError()))),
      )
    }),
  )

  return storeLayer.pipe(Layer.provide(database))
}
