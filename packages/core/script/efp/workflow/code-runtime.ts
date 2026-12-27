import { Context, Effect, Schema, type Scope } from "effect"
import type { CodeReceipt, CodeSession } from "./code-receipt"
import type { ProviderTextConfig, ProviderTextOptions, ProviderTextResult } from "./provider-text"

/** Only stable error codes cross the host boundary. */
export class CodeRuntimeError extends Schema.TaggedError<CodeRuntimeError>()("CodeRuntimeError", {
  code: Schema.String,
}) {}

/** A single bounded prompt in a role's session, pinned to one admitted worktree. */
export interface CodeRequest {
  readonly directory: string
  readonly role: CodeSession["role"]
  readonly text: string
  readonly output: Schema.Constraint
  readonly system: string
  readonly maxTokens: number
  /** Count dispatch to the pinned connection and persist measured usage before session teardown. */
  readonly account: (usage?: ProviderTextResult["usage"]) => Effect.Effect<void, unknown>
  /** Persist identifiers before dispatch and after an answer, even when execution fails later. */
  readonly record: (sessions: readonly CodeSession[]) => Effect.Effect<void, unknown>
}

/** Only the scoped OpenCode host can dispatch a code generation. */
export interface CodeAgent {
  readonly send: (request: CodeRequest) => Effect.Effect<ProviderTextResult, CodeRuntimeError>
}

export interface CodeHostOptions {
  readonly receipt: CodeReceipt
  readonly audit?: boolean
}

/** Opens one isolated session family for an attempt, never shared across workflows. */
export class CodeRuntime extends Context.Service<CodeRuntime, {
  readonly open: (config: ProviderTextConfig, options?: ProviderTextOptions, host?: CodeHostOptions) =>
    Effect.Effect<CodeAgent, CodeRuntimeError, Scope.Scope>
}>()("EFP/Workflow/CodeRuntime") {}
