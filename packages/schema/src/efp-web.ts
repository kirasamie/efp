import { Schema } from "effect"
import { ProviderSpending } from "./efp-desktop-provider.js"
import { WorkflowTaskBudget } from "./efp-workflow-budget.js"

/** The local Desktop client never accepts a destination from a renderer or a project. */
export const efpLocalWebOrigin = "http://127.0.0.1:4319"

/** Public gateway capabilities. This message does not grant access to a workspace. */
export const EfpWebLogin = Schema.Struct({
  providers: Schema.Array(Schema.Literals(["github", "google"])),
  pairing: Schema.Boolean,
})

/** An authenticated workspace label. The identifier is a display hint and grants no access. */
export interface EfpWebHistory extends Schema.Schema.Type<typeof EfpWebHistory> {}
export const EfpWebHistory = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  storage: Schema.Literals(["profile", "web-data"]),
}).annotate({ identifier: "Efp.Web.History" })

/** Read-only snapshot. Provider credentials, rates, endpoints and complete conversation IDs stay private. */
export const EfpWebSpending = Schema.Struct({
  ...WorkflowTaskBudget.fields,
  recent: Schema.Array(ProviderSpending).check(Schema.isMaxLength(8)),
}).annotate({ identifier: "Efp.Web.Spending" })
export type EfpWebSpending = typeof EfpWebSpending.Type
