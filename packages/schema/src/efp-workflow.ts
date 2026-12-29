import { Schema } from "effect"
import { EfpSessionTraceEvent } from "./efp-session-trace.js"

/** Git object ID from a SHA-1 or SHA-256 repository. */
const GitRevision = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/))

/** Small identifier suitable for transport and idempotency lookup. */
const Identifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,128}$/))

/** Read-only snapshot of the configured repository; a detached HEAD has no branch. */
export const WorkflowRepository = Schema.Struct({
  repoId: Identifier,
  branch: Schema.NullOr(Schema.String),
  baseRevision: GitRevision,
})

export type WorkflowRepository = typeof WorkflowRepository.Type

/** Pins a task to the Git context the requester saw and optionally identifies the previous attempt. */
export const StartWorkflow = Schema.Struct({
  repoId: Identifier,
  expectedBaseRevision: GitRevision,
  requestId: Identifier,
  task: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8000)),
  retryOf: Schema.optionalKey(Identifier),
})

export type StartWorkflow = typeof StartWorkflow.Type

/** Local run state, including a durable pause for an operator's clarification. */
export const WorkflowRunStatus = Schema.Literals(["accepted", "stopped", "awaiting-input"])

export type WorkflowRunStatus = typeof WorkflowRunStatus.Type

/** Accepted run details returned before agents or side effects begin. */
export const WorkflowRun = Schema.Struct({
  ...WorkflowRepository.fields,
  runId: Identifier,
  task: Schema.String,
  createdAt: Schema.Number,
  status: WorkflowRunStatus,
  retryOf: Schema.optionalKey(Identifier),
})

export type WorkflowRun = typeof WorkflowRun.Type

/** A bounded, newest-first window of Git-pinned runs from one repository. */
export const WorkflowRunPage = Schema.Struct({
  items: Schema.Array(WorkflowRun),
  nextCursor: Schema.NullOr(Schema.String),
})

export type WorkflowRunPage = typeof WorkflowRunPage.Type

/** Identifier used to retrieve a single accepted run. */
export const WorkflowRunId = Identifier

/** Positive position in the append-only journal of one run. */
export const WorkflowEventSequence = Schema.Int.check(Schema.isGreaterThan(0))

/** Records the exact model and lifecycle status of a local research role without any message content. */
export const WorkflowAgentStepEvent = Schema.Struct({
  role: Schema.Literals(["decision", "researcher", "developer", "reviewer"]),
  status: Schema.Literals(["started", "succeeded", "failed", "interrupted"]),
  providerId: Identifier,
  modelId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/)),
})

export type WorkflowAgentStepEvent = typeof WorkflowAgentStepEvent.Type

/** Evidence of admission, controls, or agent activity on the pinned revision. */
export const WorkflowRunEvent = Schema.Struct({
  runId: WorkflowRunId,
  sequence: WorkflowEventSequence,
  type: Schema.Literals([
    "run.accepted",
    "run.stopped",
    "run.resumed",
    "run.clarification.requested",
    "run.clarification.answered",
    "run.review.accepted",
    "run.review.changes-requested",
    "agent.step.changed",
    "desktop.trace.recorded",
  ]),
  agent: Schema.optionalKey(WorkflowAgentStepEvent),
  desktop: Schema.optionalKey(EfpSessionTraceEvent),
  revision: GitRevision,
  occurredAt: Schema.Int,
}).check(
  Schema.makeFilter(
    (event) =>
      (event.type === "agent.step.changed") === (event.agent !== undefined) &&
      (event.type === "desktop.trace.recorded") === (event.desktop !== undefined),
    { message: "Event metadata must match its source type" },
  ),
)

export type WorkflowRunEvent = typeof WorkflowRunEvent.Type

/** An ascending journal page and the position from which the next page begins. */
export const WorkflowRunEventPage = Schema.Struct({
  items: Schema.Array(WorkflowRunEvent),
  nextAfter: Schema.NullOr(WorkflowEventSequence),
})

export type WorkflowRunEventPage = typeof WorkflowRunEventPage.Type

const commandPosition = { requestId: Identifier, expectedSequence: WorkflowEventSequence }

/** Nonempty clarification text shared by the command and persisted checkpoint. */
const ClarificationAnswer = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(2000))

/** A local operator command with a stable retry key and displayed journal position. */
export const WorkflowRunCommand = Schema.Union([
  Schema.Struct({ ...commandPosition, command: Schema.Literals(["stop", "resume"]) }),
  Schema.Struct({ ...commandPosition, command: Schema.Literal("ask-clarification") }),
  Schema.Struct({
    ...commandPosition,
    command: Schema.Literal("answer-clarification"),
    checkpointId: Identifier,
    answer: ClarificationAnswer,
  }),
])

export type WorkflowRunCommand = typeof WorkflowRunCommand.Type

/** The single versioned checkpoint and, once submitted, the resolution in its original run. */
export const WorkflowClarificationCheckpoint = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  checkpointId: Identifier,
  reason: Schema.Literal("task-ambiguous"),
  question: Schema.String,
  requestedAt: Schema.Int,
  requestedSequence: WorkflowEventSequence,
  answer: Schema.NullOr(
    Schema.Struct({ text: ClarificationAnswer, sequence: WorkflowEventSequence, answeredAt: Schema.Int }),
  ),
})

export type WorkflowClarificationCheckpoint = typeof WorkflowClarificationCheckpoint.Type

/** Consistent clarification and optimistic position for one Git-pinned run. */
export const WorkflowRunClarification = Schema.Struct({
  runId: WorkflowRunId,
  status: WorkflowRunStatus,
  asOfSequence: WorkflowEventSequence,
  canRequestClarification: Schema.Boolean,
  checkpoint: Schema.NullOr(WorkflowClarificationCheckpoint),
})

export type WorkflowRunClarification = typeof WorkflowRunClarification.Type

/** Receipt of a committed change and the event that records it. */
export const WorkflowRunCommandResult = Schema.Struct({ run: WorkflowRun, event: WorkflowRunEvent })

export type WorkflowRunCommandResult = typeof WorkflowRunCommandResult.Type

const AttemptCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const KnownTokens = Schema.NullOr(AttemptCount)

/** Counts reported by the provider for a single generation. */
export const WorkflowProviderUsage = Schema.Struct({
  inputTokens: AttemptCount,
  outputTokens: AttemptCount,
  totalTokens: AttemptCount,
})

/** Public status and usage for a synthetic provider attempt; request and response content stay out of the report. */
export const WorkflowProviderAttempt = Schema.Struct({
  attemptId: Identifier,
  provider: Schema.String,
  model: Schema.String,
  status: Schema.Literals(["pending", "succeeded", "failed", "unknown"]),
  startedAt: Schema.Int,
  finishedAt: Schema.NullOr(Schema.Int),
  usage: Schema.NullOr(WorkflowProviderUsage),
  failure: Schema.NullOr(
    Schema.Literals([
      "provider-auth",
      "provider-rate-limit",
      "provider-reasoning-unsupported",
      "provider-timeout",
      "provider-unavailable",
      "provider-invalid-response",
    ]),
  ),
})

export type WorkflowProviderAttempt = typeof WorkflowProviderAttempt.Type

/** Idempotency key for a user-initiated synthetic provider check. */
export const StartWorkflowProviderAttempt = Schema.Struct({ requestId: Identifier })

/** Snapshot of evidence, role contributions, and measured usage for a persisted run. */
export const WorkflowRunReport = Schema.Struct({
  runId: WorkflowRunId,
  baseRevision: GitRevision,
  status: WorkflowRunStatus,
  asOfSequence: WorkflowEventSequence,
  admission: Schema.Struct({
    ...WorkflowRunEvent.fields,
    sequence: Schema.Literal(1),
    type: Schema.Literal("run.accepted"),
  }),
  outcome: Schema.Literal("unverified"),
  roles: Schema.Array(Schema.Struct({ role: Schema.String, attempts: AttemptCount, knownTokens: KnownTokens })),
  criteria: Schema.Array(
    Schema.Struct({ label: Schema.String, status: Schema.Literals(["passed", "failed", "unknown"]) }),
  ),
  usage: Schema.Struct({ knownTokens: KnownTokens, measuredAttempts: AttemptCount, totalAttempts: AttemptCount }),
  providerAttempts: Schema.Array(WorkflowProviderAttempt),
})

export type WorkflowRunReport = typeof WorkflowRunReport.Type

/** Safe failure codes exposed by the local workflow HTTP service. */
const FailureCode = Schema.Literals([
  "invalid-input",
  "invalid-origin",
  "repo-not-available",
  "run-not-found",
  "head-unborn",
  "git-unavailable",
  "git-timeout",
  "git-failed",
  "revision-changed",
  "sequence-changed",
  "invalid-transition",
  "request-conflict",
  "service-unavailable",
  "provider-unconfigured",
  "provider-in-progress",
  "budget-unavailable",
  "trace-unconfigured",
  "trace-source-unavailable",
  "trace-scope-mismatch",
])

/** Public failure body with an updated revision when available. */
export const WorkflowFailure = Schema.Struct({
  code: FailureCode,
  currentRevision: Schema.optionalKey(GitRevision),
})

export type WorkflowFailure = typeof WorkflowFailure.Type
