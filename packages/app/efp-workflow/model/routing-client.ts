import {
  WorkflowRoutingCatalog,
  WorkflowRoutingDecision,
  type WorkflowRoutingPreview,
} from "@opencode/schema/efp-routing"
import { Context, Effect, Layer, Schema } from "effect"
import { requestWorkflow, type GitStartError } from "./git-start-client"

/** Client boundary for local model catalog reads and route previews. */
export class RoutingClient extends Context.Service<
  RoutingClient,
  {
    /** Reads the pinned catalog without starting a workflow. */
    readonly catalog: () => Effect.Effect<WorkflowRoutingCatalog, GitStartError>
    /** Submits the task to the local planner and receives a typed decision. */
    readonly preview: (input: WorkflowRoutingPreview) => Effect.Effect<WorkflowRoutingDecision, GitStartError>
  }
>()("EFP/RoutingClient") {}

const decodeCatalog = Schema.decodeUnknownEffect(WorkflowRoutingCatalog, { onExcessProperty: "error" })
const decodeDecision = Schema.decodeUnknownEffect(WorkflowRoutingDecision, { onExcessProperty: "error" })

/** Reuses the same-origin workflow transport with strict routing response schemas. */
export const routingHttpLayer = Layer.succeed(
  RoutingClient,
  RoutingClient.of({
    catalog: () => requestWorkflow("/api/efp/routing/catalog", { method: "GET" }, decodeCatalog),
    preview: (input) =>
      requestWorkflow(
        "/api/efp/routing/preview",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) },
        decodeDecision,
      ),
  }),
)

/** Gets the local catalog through the active client layer. */
export function readRoutingCatalog() {
  return Effect.flatMap(RoutingClient, (client) => client.catalog())
}

/** Calculates a route preview through the active client layer. */
export function previewRouting(input: WorkflowRoutingPreview) {
  return Effect.flatMap(RoutingClient, (client) => client.preview(input))
}
