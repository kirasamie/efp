import { SqliteClient } from "@effect/sql-sqlite-bun"
import {
  WorkflowRun,
  type StartWorkflow,
  type WorkflowProviderAttempt,
  type WorkflowRunClarification,
  type WorkflowRunCommand,
  type WorkflowRunCommandResult,
  type WorkflowRunEvent,
  type WorkflowRunReport,
} from "@opencode/schema/efp-workflow"
import { Clock, Context, Data, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { randomUUID } from "node:crypto"
import { mkdir, stat } from "node:fs/promises"
import { dirname } from "node:path"
import { restrictToOwner } from "../../../src/database/file-access"
import { createProviderAttemptStore } from "./provider-attempt-store"
import { createRunClarificationStore } from "./run-clarification-store"
import {
  canRequestClarification,
  legacyRunCommandStatus,
  nextRunStatus,
  runCommandEvents,
  runCommandFingerprint,
  taskAmbiguousQuestion,
} from "./run-command-policy"
import { createRunEventStore } from "./run-events-store"
import { readRunReport } from "./run-report-store"

/** A storage failure mapped to a generic response without exposing local database details. */
export class RunStoreError extends Data.TaggedError("EFP/RunStoreError") {}

/** An operator command was stale, invalid, conflicting, or outside this repository. */
export class RunCommandError extends Data.TaggedError("EFP/RunCommandError")<{
  readonly code:
    | "run-not-found"
    | "sequence-changed"
    | "invalid-transition"
    | "request-conflict"
    | "provider-in-progress"
}> {}

const pendingWindowMs = 120_000

/** Makes interrupted admissions visible after the adapter deadline without issuing another request. */
function observeAttempt(attempt: WorkflowProviderAttempt, now: number): WorkflowProviderAttempt {
  return attempt.status === "pending" && now - attempt.startedAt > pendingWindowMs
    ? { ...attempt, status: "unknown" }
    : attempt
}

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
    /** Reads the checkpoint, status, and journal position from one authorized snapshot. */
    readonly clarification: (
      repoId: string,
      runId: string,
    ) => Effect.Effect<WorkflowRunClarification | undefined, RunStoreError>
    /** Reads one consistent report snapshot within the configured worktree. */
    readonly report: (repoId: string, runId: string) => Effect.Effect<WorkflowRunReport | undefined, RunStoreError>
    /** Spends the idempotency key before the one authorized outbound request. */
    readonly reserveProviderAttempt: (
      repoId: string,
      runId: string,
      requestId: string,
      attempt: WorkflowProviderAttempt,
    ) => Effect.Effect<{ fresh: boolean; attempt: WorkflowProviderAttempt }, RunStoreError | RunCommandError>
    /** Stores the terminal result of a provider call. */
    readonly finishProviderAttempt: (attempt: WorkflowProviderAttempt) => Effect.Effect<void, RunStoreError>
    /** Loads the next window of authorized journal entries. */
    readonly events: (
      repoId: string,
      runId: string,
      after: number,
      limit: number,
    ) => Effect.Effect<readonly WorkflowRunEvent[], RunStoreError>
    /** Commits a matching status and event together, keeping the original receipt on retry. */
    readonly command: (
      repoId: string,
      runId: string,
      command: WorkflowRunCommand,
    ) => Effect.Effect<WorkflowRunCommandResult, RunStoreError | RunCommandError>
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
    const journal = createRunEventStore(sql)
    yield* journal.initialize.pipe(Effect.mapError(storeError))
    const clarifications = createRunClarificationStore(sql)
    yield* clarifications.initialize.pipe(Effect.mapError(storeError))
    const attempts = createProviderAttemptStore(sql)
    yield* attempts.initialize.pipe(Effect.mapError(storeError))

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
            yield* journal.initial(row)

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

    /** Reads the latest event position and checkpoint with the same authorized run status. */
    const clarification = (repoId: string, runId: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const run = yield* get(repoId, runId)
            if (!run) return

            const checkpoint = yield* clarifications.read(runId)
            const asOfSequence = yield* journal.latest(runId)
            return {
              runId,
              status: run.status,
              asOfSequence,
              canRequestClarification: canRequestClarification(run, checkpoint),
              checkpoint,
            } satisfies WorkflowRunClarification
          }),
        )
        .pipe(Effect.mapError(storeError))

    /** Commits the transition, checkpoint, event and replay data in one SQLite transaction. */
    const command = Effect.fn("EFP.RunStore.command")(function* (
      repoId: string,
      runId: string,
      input: WorkflowRunCommand,
    ) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* get(repoId, runId)
            if (!row) return yield* new RunCommandError({ code: "run-not-found" })

            const eventType = runCommandEvents[input.command]
            const fingerprint = runCommandFingerprint(input)
            const recorded = yield* journal.byCommand(runId, input.requestId)
            if (recorded) {
              if (
                recorded.type !== eventType ||
                recorded.sequence !== input.expectedSequence + 1 ||
                recorded.revision !== row.baseRevision
              ) {
                return yield* new RunCommandError({ code: "request-conflict" })
              }

              const receipt = yield* clarifications.readReceipt(runId, recorded.sequence)
              if (receipt && receipt.fingerprint !== fingerprint) {
                return yield* new RunCommandError({ code: "request-conflict" })
              }
              const status = receipt?.status ?? legacyRunCommandStatus(recorded)
              if (!status) return yield* storeError()

              return { run: { ...toWorkflowRun(row), status }, event: recorded }
            }

            const latest = yield* journal.latest(runId)
            if (latest !== input.expectedSequence) return yield* new RunCommandError({ code: "sequence-changed" })
            const checkpoint = yield* clarifications.read(runId)
            const status = nextRunStatus(row, checkpoint, input)
            if (!status) return yield* new RunCommandError({ code: "invalid-transition" })

            const occurredAt = yield* Clock.currentTimeMillis
            const sequence = latest + 1
            const event = {
              runId,
              sequence,
              type: eventType,
              revision: row.baseRevision,
              occurredAt,
            } satisfies WorkflowRunEvent
            if (input.command === "ask-clarification") {
              yield* clarifications.request(runId, {
                schemaVersion: 1,
                checkpointId: randomUUID(),
                reason: "task-ambiguous",
                question: taskAmbiguousQuestion,
                requestedSequence: sequence,
                requestedAt: occurredAt,
                answer: null,
              })
            }

            if (input.command === "answer-clarification") {
              yield* clarifications.answer(runId, input.checkpointId, {
                text: input.answer,
                sequence,
                answeredAt: occurredAt,
              })
            }

            yield* journal.append(event, input.requestId)
            yield* clarifications.appendReceipt(runId, sequence, fingerprint, status)
            yield* sql`UPDATE efp_runs_v1 SET status = ${status} WHERE repo_id = ${repoId} AND run_id = ${runId}`
            return { run: { ...toWorkflowRun(row), status }, event }
          }),
        )
        .pipe(Effect.mapError((error) => (error instanceof RunCommandError ? error : storeError())))
    })

    const report = (repoId: string, runId: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const base = yield* readRunReport(sql, repoId, runId)
            if (!base) return
            const rows = yield* attempts.list(runId)
            const now = Date.now()
            return { ...base, providerAttempts: rows.map((attempt) => observeAttempt(attempt, now)) }
          }),
        )
        .pipe(Effect.mapError(storeError))

    const reserveProviderAttempt = (
      repoId: string,
      runId: string,
      requestId: string,
      attempt: WorkflowProviderAttempt,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const run = yield* get(repoId, runId)
            if (!run) return yield* new RunCommandError({ code: "run-not-found" })
            const replay = yield* attempts.byRequest(runId, requestId)
            if (replay) return { fresh: false, attempt: observeAttempt(replay, attempt.startedAt) }
            if (run.status !== "accepted") return yield* new RunCommandError({ code: "invalid-transition" })
            if (yield* attempts.active(runId, attempt.startedAt - pendingWindowMs)) {
              return yield* new RunCommandError({ code: "provider-in-progress" })
            }
            yield* attempts.insert(runId, requestId, attempt)
            return { fresh: true, attempt }
          }),
        )
        .pipe(Effect.mapError((error) => (error instanceof RunCommandError ? error : storeError())))

    return RunStore.of({
      report,
      clarification,
      reserveProviderAttempt,
      finishProviderAttempt: (attempt) => attempts.finish(attempt).pipe(Effect.asVoid, Effect.mapError(storeError)),
      byRequest,
      admit,
      list,
      get,
      events: (repoId, runId, after, limit) =>
        journal.list(repoId, runId, after, limit).pipe(Effect.mapError(storeError)),
      command,
    })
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
