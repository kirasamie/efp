import {
  WorkflowRoutingProfile,
  type WorkflowRoutingCatalog,
  type WorkflowRoutingDecision,
  type WorkflowRoutingPreview,
} from "@opencode/schema/efp-routing"
import { NodeServices } from "@effect/platform-node"
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { previewWorkflowRouting } from "./routing-policy"

const maxProfileBytes = 32 * 1024
const decodeProfile = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkflowRoutingProfile), {
  onExcessProperty: "error",
})

/** Provides one local catalog snapshot and calculates previews without external effects. */
export class RoutingService extends Context.Service<
  RoutingService,
  {
    /** Returns the visible state of the pinned profile without exposing file paths. */
    readonly catalog: () => Effect.Effect<WorkflowRoutingCatalog>
    /** Resolves a preview using only the pinned profile and submitted task. */
    readonly preview: (input: WorkflowRoutingPreview, pinned?: readonly string[],
      scope?: { manualOnly: readonly string[]; batch: boolean }) => Effect.Effect<WorkflowRoutingDecision>
  }
>()("EFP/RoutingService") {}

/** Blocks ambiguous profiles with more than one declaration for a model, effort or role. */
function hasUniqueAssignments(profile: WorkflowRoutingProfile) {
  const modelKeys = profile.models.map(({ providerId, modelId }) => JSON.stringify([providerId, modelId]))
  if (new Set(modelKeys).size !== modelKeys.length) return false
  for (const assignments of Object.values(profile.auto)) {
    if (new Set(assignments.map(({ role }) => role)).size !== assignments.length) return false
    for (const assignment of assignments) {
      const ids = [assignment.model.modelId, ...(assignment.fallbacks ?? [])]
      if (new Set(ids).size !== ids.length) return false
    }
  }
  return profile.models.every(({ reasoningEfforts }) => new Set(reasoningEfforts).size === reasoningEfforts.length)
}

/** Reads a small regular file and fails closed before it can populate the catalog. */
const loadProfile = Effect.fnUntraced(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem
    const info = yield* fs.stat(path)
    if (info.type !== "File" || info.size === 0n || info.size > BigInt(maxProfileBytes)) return

    const file = yield* fs.open(path, { flag: "r" })
    const contents = yield* file.readAlloc(maxProfileBytes + 1)
    if (Option.isNone(contents) || contents.value.length > maxProfileBytes) return

    const profile = yield* decodeProfile(new TextDecoder().decode(contents.value))
    if (hasUniqueAssignments(profile)) return profile
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
)

/** Pins the profile to the lifetime of the workflow runtime. */
export function routingServiceLayer(profilePath?: string, manualOnly: readonly string[] = []) {
  return Layer.effect(
    RoutingService,
    Effect.gen(function* () {
      const path = profilePath?.trim()
      const profile = path ? yield* loadProfile(path) : undefined
      const status = profile ? "ready" : path ? "invalid" : "unconfigured"
      const catalog = {
        status,
        ...(profile?.taskBudget && { taskBudget: profile.taskBudget }),
        profileVersion: profile?.version ?? null,
        models: profile?.models ?? [],
      } satisfies WorkflowRoutingCatalog

      return RoutingService.of({
        catalog: () => Effect.succeed(catalog),
        preview: (input, pinned, scope) => Effect.sync(() =>
          previewWorkflowRouting(input, profile, pinned, new Set([...manualOnly, ...(scope?.manualOnly ?? [])]), scope?.batch)),
      })
    }),
  ).pipe(Layer.provide(NodeServices.layer))
}
