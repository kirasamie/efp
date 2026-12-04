import { EfpSessionTraceEvent } from "@opencode/schema/efp-session-trace"
import type { SessionEvent } from "@opencode/schema/session-event"
import type { TokenUsage } from "@opencode/schema/token-usage"
import { Option, Schema } from "effect"

const decodeTrace = Schema.decodeUnknownOption(EfpSessionTraceEvent)

/** Native usage maps missing counters to zero, so only evidenced positive counts are exported. */
function measuredUsage(tokens: TokenUsage.Info | undefined) {
  if (
    !tokens ||
    !Number.isSafeInteger(tokens.input) ||
    !Number.isSafeInteger(tokens.output) ||
    tokens.input <= 0 ||
    tokens.output <= 0
  )
    return undefined
  return { inputTokens: tokens.input, outputTokens: tokens.output }
}

/** Identifies simple, explicit test commands without exporting the command line. */
export function processCategory(command: string) {
  const testCommand =
    /^(?:(?:bun|npm|pnpm|yarn)(?: +run)? +test(?::[\w-]+)?|(?:npx +)?(?:vitest|pytest)|(?:npx +)?playwright +test|(?:go|cargo) +test)(?: +|$)/u
  return !/[\r\n;&|<>\x60$]/u.test(command) && testCommand.test(command.trim()) ? "test" : "command"
}

/** Projects an allowlisted trace event without forwarding native payload fields or unchecked IDs. */
export function toEfpSessionTrace(event: SessionEvent.DurableEvent): EfpSessionTraceEvent | undefined {
  const base = { sequence: event.durable.seq, occurredAt: event.created }
  switch (event.type) {
    case "session.inbox.delivered":
      return Option.getOrUndefined(
        decodeTrace({
          ...base,
          kind: "input",
          messageId: event.data.inboxID,
          ...(event.data.efpWorktree ? { worktree: event.data.efpWorktree } : {}),
        }),
      )
    case "session.step.started":
      return Option.getOrUndefined(
        decodeTrace({
          ...base,
          kind: "step.started",
          messageId: event.data.assistantMessageID,
          agentId: event.data.agent,
          providerId: event.data.model.providerID,
          modelId: event.data.model.id,
        }),
      )
    case "session.step.ended":
    case "session.step.failed": {
      const usage = measuredUsage(event.data.tokens)
      return Option.getOrUndefined(
        decodeTrace({
          ...base,
          kind: event.type === "session.step.ended" ? "step.succeeded" : "step.failed",
          messageId: event.data.assistantMessageID,
          ...(usage ? { usage } : {}),
        }),
      )
    }
    case "session.tool.input.started":
      return Option.getOrUndefined(
        decodeTrace({
          ...base,
          kind: "tool.started",
          messageId: event.data.assistantMessageID,
          operationId: event.data.id,
          toolName: event.data.name,
        }),
      )
    case "session.tool.success":
    case "session.tool.failed":
      return Option.getOrUndefined(
        decodeTrace({
          ...base,
          kind: event.type === "session.tool.success" ? "tool.succeeded" : "tool.failed",
          messageId: event.data.assistantMessageID,
          operationId: event.data.id,
        }),
      )
    case "session.efp.process":
      return Option.getOrUndefined(
        decodeTrace({
          ...base,
          kind: "process." + event.data.status,
          operationId: event.data.operationId,
          category: event.data.category,
          ...(event.data.exitCode === undefined ? {} : { exitCode: event.data.exitCode }),
        }),
      )
    case "session.shell.started":
      return Option.getOrUndefined(
        decodeTrace({
          ...base,
          kind: "process.started",
          operationId: event.data.shell.id,
          category: processCategory(event.data.shell.command),
        }),
      )
    case "session.shell.ended": {
      const shell = event.data.shell
      const exit = shell.exit
      return Option.getOrUndefined(
        decodeTrace({
          ...base,
          kind: shell.status === "exited" && exit === 0 ? "process.succeeded" : "process.failed",
          operationId: shell.id,
          category: processCategory(shell.command),
          ...(exit !== undefined && Number.isSafeInteger(exit) ? { exitCode: exit } : {}),
        }),
      )
    }
    case "session.moved":
      return Option.getOrUndefined(decodeTrace({ ...base, kind: "scope.changed" }))
    case "session.execution.succeeded":
      return Option.getOrUndefined(decodeTrace({ ...base, kind: "execution.succeeded" }))
    case "session.execution.failed":
      return Option.getOrUndefined(decodeTrace({ ...base, kind: "execution.failed" }))
    case "session.execution.interrupted":
      return Option.getOrUndefined(decodeTrace({ ...base, kind: "execution.interrupted" }))
  }
}
