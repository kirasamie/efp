import { Context, Effect, Schema, type Scope } from "effect"
import type { CodeReceipt, CodeSession } from "./code-receipt"
import type { CodeCharge } from "./code-budget"
import type { ProviderTextConfig, ProviderTextOptions, ProviderTextResult } from "./provider-text"

/** Only stable error codes cross the host boundary. */
export class CodeRuntimeError extends Schema.TaggedError<CodeRuntimeError>()("CodeRuntimeError", {
  code: Schema.String,
}) {}

/** A single bounded prompt in a role's session, pinned to one admitted worktree. */
export interface CodeRequest {
  readonly directory: string
  readonly role: CodeSession["role"]
  /** Zero-based assignment for a decomposed developer step. Other roles omit it. */
  readonly workerIndex?: number
  readonly text: string
  readonly output: Schema.Constraint
  readonly system: string
  readonly maxTokens: number
  /** Authorize exactly one dispatch before fetch, then reconcile before the answer is used. */
  readonly account: (event: CodeCharge) => Effect.Effect<void, CodeRuntimeError>
  /** Persist identifiers before dispatch and after an answer, even when execution fails later. */
  readonly record: (sessions: readonly CodeSession[]) => Effect.Effect<void, unknown>
}

/** Only the scoped OpenCode host can dispatch a code generation. */
export interface CodeAgent {
  readonly send: (request: CodeRequest) => Effect.Effect<ProviderTextResult, CodeRuntimeError>
}

/** Per-role overrides bind whole trusted connections, never individual credentials. */
export interface CodeHostOptions {
  readonly receipt: CodeReceipt
  readonly connections?: Partial<Record<CodeSession["role"], ProviderTextConfig>>
  readonly audit?: boolean
}

/** Opens one isolated session family for an attempt, never shared across workflows. */
export class CodeRuntime extends Context.Service<CodeRuntime, {
  readonly open: (config: ProviderTextConfig, options?: ProviderTextOptions, host?: CodeHostOptions) =>
    Effect.Effect<CodeAgent, CodeRuntimeError, Scope.Scope>
}>()("EFP/Workflow/CodeRuntime") {}
