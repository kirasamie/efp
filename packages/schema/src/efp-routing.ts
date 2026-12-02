import { Schema } from "effect"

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
  reasoningEfforts: Schema.Array(ReasoningEffort).check(Schema.isMaxLength(3)),
})

/** Pins the exact model and expected class of an Auto role. */
const AutoAssignment = Schema.Struct({ role: ModelRole, model: ModelRef, modelClass: ModelClass })
const EffortAssignments = Schema.Array(AutoAssignment).check(Schema.isMaxLength(4))

/** Server-owned model snapshot and declared Auto assignments by Effort. */
export const WorkflowRoutingProfile = Schema.Struct({
  version: Token,
  models: Schema.Array(CatalogModel).check(Schema.isMaxLength(64)),
  auto: Schema.Struct({ low: EffortAssignments, standard: EffortAssignments, high: EffortAssignments }),
})

export type WorkflowRoutingProfile = typeof WorkflowRoutingProfile.Type

/** Exposes safe catalog fields and the local profile's readiness. */
export const WorkflowRoutingCatalog = Schema.Struct({
  status: Schema.Literals(["ready", "unconfigured", "invalid"]),
  profileVersion: Schema.NullOr(Token),
  models: Schema.Array(CatalogModel).check(Schema.isMaxLength(64)),
})

export type WorkflowRoutingCatalog = typeof WorkflowRoutingCatalog.Type

/** A local preview input. The supplied task is used only to choose a route. */
export const WorkflowRoutingPreview = Schema.Struct({
  task: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8_000)),
  selection: Schema.Union([
    Schema.Struct({ mode: Schema.Literal("auto"), effort: AutoEffort }),
    Schema.Struct({
      mode: Schema.Literal("manual"),
      model: ModelRef,
      reasoning: Schema.optionalKey(ReasoningEffort),
    }),
  ]),
})

export type WorkflowRoutingPreview = typeof WorkflowRoutingPreview.Type

/** A preview step. Deterministic tests have no model assignment. */
const PlanStep = Schema.Struct({
  role: Schema.Literals(["decision", "developer", "researcher", "reviewer", "tests"]),
  model: Schema.NullOr(ModelRef),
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
