import type { WorkflowResearchReceipt } from "@opencode/schema/efp-routing"
import { createDesktopTraceStore } from "./desktop-trace-store"
import { createResearchStore, interruptResearch, researchDeadline } from "./research-store"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import {
  WorkflowRun,
  WorkflowRunId,
  type StartWorkflow,
  type WorkflowAgentStepEvent,
  type WorkflowProviderAttempt,
  type WorkflowRunClarification,
  type WorkflowRunCommand,
  type WorkflowRunCommandResult,
  type WorkflowRunEvent,
  type WorkflowRunReport,
} from "@opencode/schema/efp-workflow"
import { Clock, Context, Data, Effect, Layer, Schema } from "effect"
import { CodeReceipt, observeCodeReceipt, type CodeHumanReviewInput, type CodeModelPhase, type CodeProgress } from "./code-receipt"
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

/** Decodes the database's nullable link before it becomes an optional API field. */
const StoredRunRow = Schema.Struct({
  ...WorkflowRun.fields,
  retryOf: Schema.NullOr(WorkflowRunId),
  sequence: Schema.Int,
})

type StoredRun = WorkflowRun & { readonly sequence: number }
const decodeStoredRows = Schema.decodeUnknownEffect(Schema.Array(StoredRunRow))

/** Removes null links from legacy rows while preserving a stable retry identifier. */
function decodeRows(input: unknown) {
  return decodeStoredRows(input).pipe(
    Effect.map((rows) => rows.map(({ retryOf, ...run }): StoredRun => retryOf === null ? run : { ...run, retryOf })),
  )
}
const decodeCodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeReceipt))

const codeRoles = {
  analysing: "decision", editing: "developer", reviewing: "reviewer",
} as const satisfies Record<CodeModelPhase, WorkflowAgentStepEvent["role"]>

/** Drops the internal position for transport to the browser. */
export function toWorkflowRun({ sequence: _, ...run }: StoredRun): WorkflowRun {
  return run
}

/** Durable admission and lookup scoped to a server-selected worktree. */
export class RunStore extends Context.Service<
  RunStore,
  {
    /** Tracks one code execution per admitted run, including a durable terminal receipt. */
    readonly code: {
      readonly get: (runId: string) => Effect.Effect<CodeReceipt | undefined, RunStoreError>
      readonly begin: (run: WorkflowRun, model: { providerId: string; modelId: string }) =>
        Effect.Effect<{ fresh: boolean; receipt: CodeReceipt }, RunStoreError | RunCommandError>
      /** Persists the active step while the same execution is still running. */
      readonly progress: (run: WorkflowRun, providerId: string, update: CodeProgress) =>
        Effect.Effect<void, RunStoreError>
      readonly finish: (run: WorkflowRun, providerId: string, receipt: CodeReceipt) =>
        Effect.Effect<CodeReceipt, RunStoreError>
      /** Commits one human verdict bound to the exact checked receipt for this repository. */
      readonly review: (repoId: string, runId: string, input: CodeHumanReviewInput) =>
        Effect.Effect<CodeReceipt, RunStoreError | RunCommandError>
    }
    /** Stores an authorized run’s session binding, cursor, and safe events. */
    readonly desktopTrace: {
      readonly snapshot: (
        runId: string,
      ) => Effect.Effect<
        Effect.Success<ReturnType<ReturnType<typeof createDesktopTraceStore>["snapshot"]>>,
        RunStoreError
      >
      readonly save: (
        ...args: Parameters<ReturnType<typeof createDesktopTraceStore>["save"]>
      ) => Effect.Effect<Effect.Success<ReturnType<ReturnType<typeof createDesktopTraceStore>["save"]>>, RunStoreError>
    }
    /** Stores one research plan and its receipt for an admitted run. */
    readonly research: {
      readonly get: (runId: string) => Effect.Effect<WorkflowResearchReceipt | undefined, RunStoreError>
      readonly reserve: (
        repoId: string,
        receipt: WorkflowResearchReceipt,
      ) => Effect.Effect<
        { readonly fresh: boolean; readonly receipt: WorkflowResearchReceipt },
        RunStoreError | RunCommandError
      >
      /** Commits the Decision question, research receipt and journal position together. */
      readonly ask: (
        repoId: string,
        runId: string,
        question: string,
        usage?: WorkflowResearchReceipt["usage"],
      ) => Effect.Effect<WorkflowResearchReceipt, RunStoreError | RunCommandError>
      /** Claims the saved answer once, returning it only to the caller that can start Researcher. */
      readonly claimAnswer: (
        repoId: string,
        runId: string,
      ) => Effect.Effect<
        { readonly receipt: WorkflowResearchReceipt; readonly answer?: string },
        RunStoreError | RunCommandError
      >
      readonly save: (receipt: WorkflowResearchReceipt) => Effect.Effect<WorkflowResearchReceipt, RunStoreError>
    }
    /** Looks up a previously accepted idempotency key before Git reads HEAD. */
    readonly byRequest: (repoId: string, requestId: string) => Effect.Effect<StoredRun | undefined, RunStoreError>
    /** Accepts a retry source only when the same repository has a terminal, retryable code receipt. */
    readonly validateRetryParent: (repoId: string, parentRunId: string) => Effect.Effect<void, RunStoreError | RunCommandError>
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
        retry_of TEXT REFERENCES efp_runs_v1(run_id),
        UNIQUE (repo_id, request_id)
      )
    `.pipe(Effect.mapError(storeError))
    yield* sql`
      CREATE INDEX IF NOT EXISTS efp_runs_v1_repo_seq ON efp_runs_v1 (repo_id, seq DESC)
    `.pipe(Effect.mapError(storeError))
    // Serialize the optional column migration when two services open an existing database.
    yield* sql.withTransaction(Effect.gen(function* () {
      const columns = yield* sql<{ name: string }>`PRAGMA table_info(efp_runs_v1)`
      if (!columns.some(({ name }) => name === "retry_of")) {
        yield* sql`ALTER TABLE efp_runs_v1 ADD COLUMN retry_of TEXT REFERENCES efp_runs_v1(run_id)`
      }
    })).pipe(Effect.mapError(storeError))
    const desktopTrace = createDesktopTraceStore(sql)
    yield* desktopTrace.initialize.pipe(Effect.mapError(storeError))
    const journal = createRunEventStore(sql)
    yield* journal.initialize.pipe(Effect.mapError(storeError))
    const clarifications = createRunClarificationStore(sql)
    yield* clarifications.initialize.pipe(Effect.mapError(storeError))
    const attempts = createProviderAttemptStore(sql)
    yield* attempts.initialize.pipe(Effect.mapError(storeError))
    yield* sql`
      CREATE TABLE IF NOT EXISTS efp_code_execution_v1 (
        run_id TEXT PRIMARY KEY NOT NULL,
        receipt TEXT NOT NULL
      )
    `.pipe(Effect.mapError(storeError))

    /** Reads the reserved receipt without consulting or contacting the provider. */
    const readCode = Effect.fnUntraced(function* (runId: string) {
      const [row] = yield* sql<{ receipt: string }>`SELECT receipt FROM efp_code_execution_v1 WHERE run_id = ${runId}`
      return row ? yield* decodeCodeReceipt(row.receipt) : undefined
    })

    /** Writes a role event at the next position in the same transaction as its receipt. */
    const appendCodeEvent = Effect.fnUntraced(function* (
      run: WorkflowRun, providerId: string, modelId: string, role: WorkflowAgentStepEvent["role"],
      status: WorkflowAgentStepEvent["status"],
    ) {
      const sequence = (yield* journal.latest(run.runId)) + 1
      const occurredAt = yield* Clock.currentTimeMillis
      yield* journal.appendAgent(
        { runId: run.runId, sequence, revision: run.baseRevision, occurredAt },
        { role, providerId, modelId, status },
      )
    })

    const research = createResearchStore(sql)
    yield* research.initialize.pipe(Effect.mapError(storeError))

    /** Projects real role transitions to the same ordered journal as operator commands. */
    const recordResearchTransitions = Effect.fnUntraced(function* (
      previous: WorkflowResearchReceipt | undefined,
      current: WorkflowResearchReceipt,
    ) {
      let sequence: number | undefined
      const occurredAt = yield* Clock.currentTimeMillis
      for (const role of ["decision", "researcher"] as const) {
        const step = current[role]
        if (previous?.[role] === step || step === "pending" || step === "skipped") continue
        const model = current.plan[role]
        if (!model) return yield* storeError()
        const status: WorkflowAgentStepEvent["status"] =
          step === "running" ? "started" : current.status === "interrupted" ? "interrupted" : step
        sequence = (sequence ?? (yield* journal.latest(current.runId))) + 1
        yield* journal.appendAgent(
          { runId: current.runId, sequence, revision: current.baseRevision, occurredAt },
          { role, status, ...model },
        )
      }
    })

    /** Commits the receipt and its allowed telemetry in the same SQLite transaction. */
    const saveResearch = (receipt: WorkflowResearchReceipt, expected: "running" | "awaiting-input" = "running") =>
      sql.withTransaction(
        Effect.gen(function* () {
          const previous = yield* research.get(receipt.runId)
          const saved = yield* research.save(receipt, expected)
          yield* recordResearchTransitions(previous, saved)
          return saved
        }),
      )

    /** Resolves an abandoned claim once with a terminal receipt and matching event. */
    const readResearch = Effect.fnUntraced(function* (runId: string) {
      const saved = yield* research.get(runId)
      const now = yield* Clock.currentTimeMillis
      if (saved?.status !== "running" || now < researchDeadline(saved)) return saved
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const current = yield* research.get(runId)
          if (current?.status !== "running" || now < researchDeadline(current)) return current
          return yield* saveResearch(interruptResearch(current, researchDeadline(current), "interrupted"))
        }),
      )
    })

    const projection = sql`
      seq AS sequence, repo_id AS repoId, run_id AS runId, branch,
      base_revision AS baseRevision, task, created_at AS createdAt, status, retry_of AS retryOf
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
              repo_id, request_id, run_id, branch, base_revision, task, search_text, created_at, status, retry_of
            ) VALUES (
              ${run.repoId}, ${command.requestId}, ${run.runId}, ${run.branch}, ${run.baseRevision},
              ${run.task}, ${search}, ${run.createdAt}, ${run.status}, ${command.retryOf ?? null}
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

    /** Checks access and terminal code evidence in a single read before any Git branch preparation. */
    const validateRetryParent = Effect.fnUntraced(function* (repoId: string, parentRunId: string) {
      const [parent] = yield* sql<{ receipt: string | null }>`
        SELECT execution.receipt
        FROM efp_runs_v1 AS run
        LEFT JOIN efp_code_execution_v1 AS execution ON execution.run_id = run.run_id
        WHERE run.repo_id = ${repoId} AND run.run_id = ${parentRunId}
      `
      if (!parent) return yield* new RunCommandError({ code: "run-not-found" })
      if (!parent.receipt) return yield* new RunCommandError({ code: "invalid-transition" })

      const receipt = yield* decodeCodeReceipt(parent.receipt)
      if (receipt.status === "failed") return
      if (receipt.status === "succeeded" && receipt.humanReview?.decision === "request-changes") return
      return yield* new RunCommandError({ code: "invalid-transition" })
    }, Effect.mapError((error) => error instanceof RunCommandError ? error : storeError()))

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
            const activeCode = yield* readCode(runId)
            if (activeCode && observeCodeReceipt(activeCode, Date.now()).status === "running")
              return yield* new RunCommandError({ code: "invalid-transition" })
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

            if (input.command === "stop") {
              const activeResearch = yield* research.get(runId).pipe(Effect.mapError(storeError))
              if (activeResearch?.status === "running")
                yield* saveResearch(interruptResearch(activeResearch, occurredAt, "run-stopped")).pipe(
                  Effect.mapError(storeError),
                )
            }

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
            const providerAttempts = rows.map((attempt) => observeAttempt(attempt, now))
            const code = yield* readCode(runId)
            if (code) {
              const status = observeCodeReceipt(code, now)
              const usage = status.usage ?? base.usage
              const roles = status.phaseUsage
                ? (["analysing", "editing", "reviewing"] as const).flatMap((phase) => {
                    const measured = status.phaseUsage?.[phase]
                    return measured ? [{ role: codeRoles[phase], attempts: measured.totalAttempts, knownTokens: measured.knownTokens }] : []
                  })
                : [{ role: "developer", attempts: usage.totalAttempts, knownTokens: usage.knownTokens }]
              const criteria: Array<WorkflowRunReport["criteria"][number]> = [
                { label: "Git diff --check", status: status.check === "passed" ? "passed" : "unknown" },
                { label: "Соответствие правки заданию · AI-ревью", status: status.review === "accepted" ? "passed" :
                  status.failure === "review-rejected" ? "failed" : "unknown" },
              ]
              if (status.humanReview) {
                criteria.push({
                  label: "Ручное ревью",
                  status: status.humanReview.decision === "accept" ? "passed" : "failed",
                })
              }
              return { ...base, providerAttempts, roles, criteria, usage }
            }
            const execution = yield* research.get(runId)
            if (execution?.mode !== "live") return { ...base, providerAttempts }
            const roles = (["decision", "researcher"] as const)
              .filter((role) => execution[role] !== "pending" && execution[role] !== "skipped")
              .map((role) => ({ role, attempts: 1, knownTokens: execution.usage?.[role]?.totalTokens ?? null }))
            const measured = roles.flatMap((role) => (role.knownTokens === null ? [] : [role.knownTokens]))
            return {
              ...base,
              roles,
              usage: {
                knownTokens: measured.length ? measured.reduce((total, value) => total + value, 0) : null,
                measuredAttempts: measured.length,
                totalAttempts: roles.length,
              },
              providerAttempts,
            }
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

    /** Serializes Decision clarification with workflow commands on the same SQL connection. */
    const askResearch = Effect.fn("EFP.RunStore.askResearch")(function* (
      repoId: string,
      runId: string,
      question: string,
      usage?: WorkflowResearchReceipt["usage"],
    ) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const run = yield* get(repoId, runId)
            if (!run) return yield* new RunCommandError({ code: "run-not-found" })
            const receipt = yield* research.get(runId)
            if (!receipt) return yield* storeError()
            if (receipt.status !== "running") return receipt
            if (run.status !== "accepted" || (yield* clarifications.read(runId)) !== null)
              return yield* saveResearch({
                ...receipt,
                status: "failed",
                failure: "clarification-unavailable",
                decision: receipt.decision === "skipped" ? "skipped" : "failed",
                researcher: "skipped",
                finishedAt: yield* Clock.currentTimeMillis,
              })
            const occurredAt = yield* Clock.currentTimeMillis
            const sequence = (yield* journal.latest(runId)) + 1
            const checkpointId = randomUUID()
            yield* clarifications.request(runId, {
              schemaVersion: 1,
              checkpointId,
              reason: "task-ambiguous",
              question,
              requestedAt: occurredAt,
              requestedSequence: sequence,
              answer: null,
            })
            yield* journal.append(
              { runId, sequence, type: "run.clarification.requested", revision: run.baseRevision, occurredAt },
              checkpointId,
            )
            yield* sql`UPDATE efp_runs_v1 SET status = ${"awaiting-input"} WHERE repo_id = ${repoId} AND run_id = ${runId}`
            return yield* saveResearch({
              ...receipt,
              ...(usage ? { usage } : {}),
              checkpointId,
              question,
              status: "awaiting-input",
              decision: receipt.decision === "skipped" ? "skipped" : "succeeded",
              researcher: "skipped",
              finishedAt: occurredAt,
            })
          }),
        )
        .pipe(Effect.mapError((error) => (error instanceof RunCommandError ? error : storeError())))
    })

    /** Claims only the accepted answer bound to this exact saved plan. */
    const claimResearchAnswer = Effect.fn("EFP.RunStore.claimResearchAnswer")(function* (
      repoId: string,
      runId: string,
    ) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const run = yield* get(repoId, runId)
            if (!run) return yield* new RunCommandError({ code: "run-not-found" })
            const receipt = yield* research.get(runId)
            if (!receipt) return yield* storeError()
            if (receipt.status !== "awaiting-input" || !receipt.checkpointId || run.status !== "accepted")
              return { receipt }
            const checkpoint = yield* clarifications.read(runId)
            if (checkpoint?.checkpointId !== receipt.checkpointId || !checkpoint.answer) return { receipt }
            const accepted = yield* saveResearch(
              {
                ...receipt,
                status: "running",
                researcher: "running",
                finishedAt: null,
                resumedAt: yield* Clock.currentTimeMillis,
              },
              "awaiting-input",
            )
            return { receipt: accepted, answer: checkpoint.answer.text }
          }),
        )
        .pipe(Effect.mapError((error) => (error instanceof RunCommandError ? error : storeError())))
    })

    return RunStore.of({
      desktopTrace: {
        snapshot: (runId) => desktopTrace.snapshot(runId).pipe(Effect.mapError(storeError)),
        save: (...args) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const result = yield* desktopTrace.save(...args)
                if (!result.conflict && !result.scopeMismatch) yield* journal.syncDesktop(args[0])
                return result
              }),
            )
            .pipe(Effect.mapError(storeError)),
      },
      code: {
        review: (repoId, runId, input) => sql.withTransaction(Effect.gen(function* () {
          const run = yield* get(repoId, runId)
          if (!run) return yield* new RunCommandError({ code: "run-not-found" })

          const previous = yield* readCode(runId)
          if (!previous || previous.status !== "succeeded" || previous.review !== "accepted" ||
            previous.check !== "passed" || !previous.diff || previous.revision !== run.baseRevision) {
            return yield* new RunCommandError({ code: "invalid-transition" })
          }

          const decided = previous.humanReview
          if (decided) {
            if (decided.decision !== input.decision || decided.comment !== input.comment)
              return yield* new RunCommandError({ code: "request-conflict" })
            return previous
          }

          const decidedAt = yield* Clock.currentTimeMillis
          const receipt = { ...previous, humanReview: { ...input, decidedAt } } satisfies CodeReceipt
          const sequence = (yield* journal.latest(runId)) + 1
          yield* journal.append({
            runId,
            sequence,
            type: input.decision === "accept" ? "run.review.accepted" : "run.review.changes-requested",
            revision: run.baseRevision,
            occurredAt: decidedAt,
          }, null)
          yield* sql`UPDATE efp_code_execution_v1 SET receipt = ${JSON.stringify(receipt)} WHERE run_id = ${runId}`
          return receipt
        })).pipe(Effect.mapError((error) => error instanceof RunCommandError ? error : storeError())),
        get: (runId) => readCode(runId).pipe(
          Effect.flatMap((receipt) => Clock.currentTimeMillis.pipe(
            Effect.map((now) => receipt && observeCodeReceipt(receipt, now)),
          )),
          Effect.mapError(storeError),
        ),
        begin: (run, model) => sql.withTransaction(Effect.gen(function* () {
          const previous = yield* readCode(run.runId)
          const now = yield* Clock.currentTimeMillis
          if (previous) return { fresh: false, receipt: observeCodeReceipt(previous, now) }
          const current = yield* get(run.repoId, run.runId)
          if (!current) return yield* new RunCommandError({ code: "run-not-found" })
          if (current.status !== "accepted" || current.baseRevision !== run.baseRevision)
            return yield* new RunCommandError({ code: "invalid-transition" })
          const receipt: CodeReceipt = {
            status: "running", phase: "analysing", changedPaths: [], modelId: model.modelId,
            revision: run.baseRevision, startedAt: now,
          }
          yield* sql`INSERT INTO efp_code_execution_v1 (run_id, receipt) VALUES (${run.runId}, ${JSON.stringify(receipt)})`
          yield* appendCodeEvent(run, model.providerId, model.modelId, "decision", "started")
          return { fresh: true, receipt }
        })).pipe(Effect.mapError((error) => error instanceof RunCommandError ? error : storeError())),
        progress: (run, providerId, update) => sql.withTransaction(Effect.gen(function* () {
          const previous = yield* readCode(run.runId)
          if (previous?.status !== "running" || !previous.modelId) return
          yield* sql`UPDATE efp_code_execution_v1 SET receipt = ${JSON.stringify({ ...previous, ...update })} WHERE run_id = ${run.runId}`
          if (previous.phase === update.phase) return
          if (previous.phase && previous.phase !== "verifying")
            yield* appendCodeEvent(run, providerId, previous.modelId, codeRoles[previous.phase], "succeeded")
          if (update.phase && update.phase !== "verifying")
            yield* appendCodeEvent(run, providerId, previous.modelId, codeRoles[update.phase], "started")
        })).pipe(Effect.mapError(storeError)),
        finish: (run, providerId, receipt) => sql.withTransaction(Effect.gen(function* () {
          const previous = yield* readCode(run.runId)
          if (!previous || previous.status !== "running" || !previous.modelId) return yield* storeError()
          const terminal = { ...receipt, usage: receipt.usage ?? previous.usage,
            phaseUsage: receipt.phaseUsage ?? previous.phaseUsage, review: receipt.review ?? previous.review }
          yield* sql`UPDATE efp_code_execution_v1 SET receipt = ${JSON.stringify(terminal)} WHERE run_id = ${run.runId}`
          if (previous.phase !== "verifying")
            yield* appendCodeEvent(run, providerId, previous.modelId, previous.phase ? codeRoles[previous.phase] : "developer",
              receipt.status === "succeeded" ? "succeeded" : receipt.failure === "interrupted" ? "interrupted" : "failed")
          return terminal
        })).pipe(Effect.mapError(storeError)),
      },
      research: {
        ask: askResearch,
        claimAnswer: claimResearchAnswer,
        get: (runId) => readResearch(runId).pipe(Effect.mapError(storeError)),
        reserve: (repoId, receipt) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const run = yield* get(repoId, receipt.runId)
                if (!run) return yield* new RunCommandError({ code: "run-not-found" })
                const previous = yield* research.get(receipt.runId)
                if (previous) return { fresh: false, receipt: previous }
                if (run.status !== "accepted" || run.baseRevision !== receipt.baseRevision)
                  return yield* new RunCommandError({ code: "invalid-transition" })
                const reserved = yield* research.reserve(receipt)
                if (reserved.fresh) yield* recordResearchTransitions(undefined, reserved.receipt)
                return reserved
              }),
            )
            .pipe(Effect.mapError((error) => (error instanceof RunCommandError ? error : storeError()))),
        save: (receipt) => saveResearch(receipt).pipe(Effect.mapError(storeError)),
      },
      report,
      clarification,
      reserveProviderAttempt,
      finishProviderAttempt: (attempt) => attempts.finish(attempt).pipe(Effect.asVoid, Effect.mapError(storeError)),
      byRequest,
      validateRetryParent,
      admit,
      list,
      get,
      events: (repoId, runId, after, limit) =>
        readResearch(runId).pipe(
          Effect.andThen(
            sql.withTransaction(
              journal.syncDesktop(runId, 128).pipe(Effect.andThen(journal.list(repoId, runId, after, limit))),
            ),
          ),
          Effect.mapError(storeError),
        ),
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
