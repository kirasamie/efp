import { Schema } from "effect"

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

/** Command that pins a task to the Git context the requester previously saw. */
export const StartWorkflow = Schema.Struct({
  repoId: Identifier,
  expectedBaseRevision: GitRevision,
  requestId: Identifier,
  task: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8000)),
})

export type StartWorkflow = typeof StartWorkflow.Type

/** Accepted run details returned before agents or side effects begin. */
export const WorkflowRun = Schema.Struct({
  ...WorkflowRepository.fields,
  runId: Identifier,
  task: Schema.String,
  createdAt: Schema.Number,
  status: Schema.Literal("accepted"),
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
  "request-conflict",
  "service-unavailable",
])

/** Public failure body with an updated revision when available. */
export const WorkflowFailure = Schema.Struct({
  code: FailureCode,
  currentRevision: Schema.optionalKey(GitRevision),
})

export type WorkflowFailure = typeof WorkflowFailure.Type
