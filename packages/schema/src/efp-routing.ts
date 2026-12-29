import { Schema } from "effect"
import { optional } from "./schema.js"
import { WorkflowModelPricing, WorkflowTaskBudget } from "./efp-workflow-budget.js"

const Token = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,128}$/))
const ModelId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/))

/** Identifies the provider and exact model to use for a model step. */
const ModelRef = Schema.Struct({ providerId: Token, modelId: ModelId })

/** Bounds Auto planning depth independently of any provider reasoning parameter. */
const AutoEffort = Schema.Literals(["low", "standard", "high"])
const ReasoningEffort = Schema.Literals(["low", "medium", "high"])
const ModelClass = Schema.Literals(["light", "balanced", "strong"])
const ModelRole = Schema.Literals(["decision", "developer", "researcher", "reviewer"])
const Intent = Schema.Literals(["code-change", "research", "question"])

/** Declares a model in the versioned server-owned profile. */
const CatalogModel = Schema.Struct({
  ...ModelRef.fields,
  roleClasses: Schema.Struct({
    decision: Schema.optionalKey(ModelClass),
    developer: Schema.optionalKey(ModelClass),
    researcher: Schema.optionalKey(ModelClass),
    reviewer: Schema.optionalKey(ModelClass),
  }),
  available: Schema.Boolean,
  contextTokens: optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))),
  maxOutputTokens: optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))),
  pricing: optional(WorkflowModelPricing),
  reasoningEfforts: Schema.Array(ReasoningEffort).check(Schema.isMaxLength(3)),
})

/** Pins the exact model and expected class of an Auto role. */
const AutoAssignment = Schema.Struct({
  role: ModelRole, model: ModelRef, modelClass: ModelClass,
  /** Same-provider alternatives explicitly authorized by the operator before any call. */
  fallbacks: optional(Schema.Array(ModelId).check(Schema.isMaxLength(4))),
})
const EffortAssignments = Schema.Array(AutoAssignment).check(Schema.isMaxLength(4))

/** Server-owned model snapshot and declared Auto assignments by Effort. */
export const WorkflowRoutingProfile = Schema.Struct({
  version: Token,
  taskBudget: optional(WorkflowTaskBudget),
  models: Schema.Array(CatalogModel).check(Schema.isMaxLength(64)),
  auto: Schema.Struct({ low: EffortAssignments, standard: EffortAssignments, high: EffortAssignments }),
})

export type WorkflowRoutingProfile = typeof WorkflowRoutingProfile.Type

/** Exposes safe catalog fields and the local profile's readiness. */
export const WorkflowRoutingCatalog = Schema.Struct({
  status: Schema.Literals(["ready", "unconfigured", "invalid"]),
  taskBudget: optional(WorkflowTaskBudget),
  profileVersion: Schema.NullOr(Token),
  models: Schema.Array(CatalogModel).check(Schema.isMaxLength(64)),
})

export type WorkflowRoutingCatalog = typeof WorkflowRoutingCatalog.Type

/** Chooses an Auto effort or one exact Manual model. */
export const WorkflowRoutingSelection = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("auto"), effort: AutoEffort }),
  Schema.Struct({
    mode: Schema.Literal("manual"),
    model: ModelRef,
    reasoning: Schema.optionalKey(ReasoningEffort),
  }),
])
export type WorkflowRoutingSelection = typeof WorkflowRoutingSelection.Type

/** A local preview input. The supplied task is used only to choose a route. */
export const WorkflowRoutingPreview = Schema.Struct({
  task: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8_000)),
  selection: WorkflowRoutingSelection,
})

export type WorkflowRoutingPreview = typeof WorkflowRoutingPreview.Type

/** A preview step. Deterministic tests have no model assignment. */
const PlanStep = Schema.Struct({
  role: Schema.Literals(["decision", "developer", "researcher", "reviewer", "tests"]),
  model: Schema.NullOr(ModelRef),
  fallback: optional(Schema.Literal(true)),
  reasoning: Schema.optionalKey(ReasoningEffort),
})

/** Planning output with an explicit local response, planned route, question or block. */
export const WorkflowRoutingDecision = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("local-reply"), message: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("planned"),
    intent: Intent,
    profileVersion: Token,
    steps: Schema.Array(PlanStep).check(Schema.isMaxLength(4)),
    maxRevisions: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  }),
  Schema.Struct({
    kind: Schema.Literal("needs-input"),
    reason: Schema.Literals(["task-ambiguous", "publication-intent"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("blocked"),
    reason: Schema.Literals([
      "profile-unavailable",
      "model-unavailable",
      "model-class-mismatch",
      "reasoning-unsupported",
      "unsupported-modality",
    ]),
    role: Schema.optionalKey(ModelRole),
  }),
])

export type WorkflowRoutingDecision = typeof WorkflowRoutingDecision.Type

/** Distinguishes local test execution from requests sent to the configured provider. */
export const WorkflowResearchMode = Schema.Literals(["fixture", "live"])
export type WorkflowResearchMode = typeof WorkflowResearchMode.Type
const ResearchConnectionId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))

/** Confirms the displayed mode and connection before starting or resuming role calls. */
export const WorkflowResearchStart = Schema.Struct({
  selection: Schema.optionalKey(WorkflowRoutingSelection),
  mode: Schema.optionalKey(WorkflowResearchMode),
  connectionId: Schema.optionalKey(ResearchConnectionId),
})
export type WorkflowResearchStart = typeof WorkflowResearchStart.Type

/** Records the exact assignments before the first fixture role starts. */
const ResearchPlan = Schema.Struct({
  profileVersion: Token,
  decision: Schema.NullOr(ModelRef),
  researcher: ModelRef,
  selection: Schema.optionalKey(WorkflowRoutingSelection),
  /** Identifies the provider connection which owns this live execution. */
  connectionId: Schema.optionalKey(ResearchConnectionId),
})

const ResearchUsage = Schema.Struct({
  inputTokens: Schema.Natural,
  outputTokens: Schema.Natural,
  totalTokens: Schema.Natural,
})
const ResearchStepStatus = Schema.Literals(["pending", "running", "succeeded", "failed", "skipped"])
const ResearchFailure = Schema.Literals([
  "provider-timeout",
  "provider-rate-limit",
  "provider-reasoning-unsupported",
  "provider-unavailable",
  "invalid-role-response",
  "clarification-unavailable",
  "run-stopped",
  "interrupted",
])

/** Limits the coordinator's output to a delegated brief or one question. */
export const WorkflowResearchDecision = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("proceed"),
    brief: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  }),
  Schema.Struct({
    kind: Schema.Literal("needs-input"),
    question: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  }),
])

/** A small result with source identifiers and bounded evidence excerpts. */
export const WorkflowResearchResult = Schema.Struct({
  summary: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(1600)),
  evidence: Schema.Array(
    Schema.Struct({
      sourceId: Token,
      excerpt: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
    }),
  ).check(Schema.isMaxLength(3)),
})

/** Durable receipt for the explicitly requested fixture execution on a run. */
export const WorkflowResearchReceipt = Schema.Struct({
  runId: Token,
  baseRevision: Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)),
  mode: WorkflowResearchMode,
  plan: ResearchPlan,
  status: Schema.Literals(["running", "succeeded", "awaiting-input", "failed", "interrupted"]),
  decision: ResearchStepStatus,
  researcher: ResearchStepStatus,
  startedAt: Schema.Natural,
  resumedAt: Schema.optionalKey(Schema.Natural),
  checkpointId: Schema.optionalKey(Token),
  finishedAt: Schema.NullOr(Schema.Natural),
  question: Schema.NullOr(Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(400))),
  result: Schema.NullOr(WorkflowResearchResult),
  failure: Schema.NullOr(ResearchFailure),
  usage: Schema.optionalKey(
    Schema.Struct({
      decision: Schema.optionalKey(ResearchUsage),
      researcher: Schema.optionalKey(ResearchUsage),
    }),
  ),
})

export type WorkflowResearchReceipt = typeof WorkflowResearchReceipt.Type

/** Reports whether the fixture may be started and returns its current or terminal receipt. */
export const WorkflowResearchResponse = Schema.Struct({
  enabled: Schema.Boolean,
  mode: Schema.optionalKey(WorkflowResearchMode),
  connectionId: Schema.optionalKey(ResearchConnectionId),
  receipt: Schema.NullOr(WorkflowResearchReceipt),
})

export type WorkflowResearchResponse = typeof WorkflowResearchResponse.Type
