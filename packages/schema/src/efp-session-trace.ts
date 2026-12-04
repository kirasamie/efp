import { Schema } from "effect"

const Id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/))
const Position = Schema.Natural
const Base = { sequence: Position, occurredAt: Position }

/** Measured input and output counts included only when known in the source event. */
const Usage = Schema.Struct({ inputTokens: Schema.Natural, outputTokens: Schema.Natural })

/** Canonical worktree identity and HEAD observed by the sidecar at input delivery. */
export const EfpTraceWorktree = Schema.Struct({
  repoId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  revision: Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)),
})

/** Deliberately narrow telemetry from the durable OpenCode session log. */
export const EfpSessionTraceEvent = Schema.Union([
  Schema.Struct({
    ...Base,
    kind: Schema.Literal("input"),
    messageId: Id,
    worktree: Schema.optionalKey(EfpTraceWorktree),
  }),
  Schema.Struct({
    ...Base,
    kind: Schema.Literal("step.started"),
    messageId: Id,
    agentId: Id,
    providerId: Id,
    modelId: Id,
  }),
  Schema.Struct({
    ...Base,
    kind: Schema.Literals(["step.succeeded", "step.failed"]),
    messageId: Id,
    usage: Schema.optionalKey(Usage),
  }),
  Schema.Struct({ ...Base, kind: Schema.Literal("tool.started"), messageId: Id, operationId: Id, toolName: Id }),
  Schema.Struct({ ...Base, kind: Schema.Literals(["tool.succeeded", "tool.failed"]), messageId: Id, operationId: Id }),
  Schema.Struct({
    ...Base,
    kind: Schema.Literal("process.started"),
    operationId: Id,
    category: Schema.Literals(["test", "command"]),
  }),
  Schema.Struct({
    ...Base,
    kind: Schema.Literals(["process.succeeded", "process.failed"]),
    operationId: Id,
    category: Schema.Literals(["test", "command"]),
    exitCode: Schema.optionalKey(Schema.Int),
  }),
  Schema.Struct({
    ...Base,
    kind: Schema.Literals(["execution.succeeded", "execution.failed", "execution.interrupted", "scope.changed"]),
  }),
])
export type EfpSessionTraceEvent = typeof EfpSessionTraceEvent.Type

/** Cursor for the scanned native events, including records filtered out of the public output. */
export const EfpSessionTracePage = Schema.Struct({
  events: Schema.Array(EfpSessionTraceEvent).check(Schema.isMaxLength(100)),
  through: Schema.NullOr(Position),
  more: Schema.Boolean,
}).annotate({ identifier: "EfpSessionTracePage" })

export type EfpSessionTracePage = typeof EfpSessionTracePage.Type

const BindingId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/))

/** Links an accepted Workflow run to one explicit OpenCode input message. */
export const EfpWorkflowTraceBinding = Schema.Struct({
  sessionId: BindingId,
  messageId: BindingId,
  through: Schema.NullOr(Position),
  status: Schema.Literals(["awaiting-message", "active", "finishing", "closed"]),
})
export type EfpWorkflowTraceBinding = typeof EfpWorkflowTraceBinding.Type

/** The persisted cursor and latest visible records for one Workflow run. */
export const EfpWorkflowTraceSnapshot = Schema.Struct({
  binding: Schema.NullOr(EfpWorkflowTraceBinding),
  events: Schema.Array(EfpSessionTraceEvent).check(Schema.isMaxLength(100)),
})
export type EfpWorkflowTraceSnapshot = typeof EfpWorkflowTraceSnapshot.Type

/** The client may bind an exact message or request another bounded scan. */
export const EfpWorkflowTraceCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("bind"), sessionId: BindingId, messageId: BindingId }),
  Schema.Struct({ action: Schema.Literal("sync") }),
])
