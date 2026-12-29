import {
  ProviderAutoConfiguration, ProviderCatalogResult, ProviderCatalogSnapshot, ProviderFailure, ProviderProfile, ProviderSave,
  ProviderDirectory, ProviderRoutingSave, ProviderAgentRequest, ProviderAgentLibrary,
} from "@opencode/schema/efp-desktop-provider"
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"

/** The trusted Windows settings surface reads and updates its profile through Desktop main. */
export const EfpProviderRpcs = RpcGroup.make(
  Rpc.make("EfpOpenLocalWeb", { error: ProviderFailure }),
  Rpc.make("EfpProviderDirectory", { success: ProviderDirectory, error: ProviderFailure }),
  Rpc.make("EfpProviderSaveRouting", { payload: ProviderRoutingSave, success: ProviderDirectory, error: ProviderFailure }),
  Rpc.make("EfpProviderAgentProfiles", { payload: ProviderAgentRequest, success: ProviderAgentLibrary, error: ProviderFailure }),
  Rpc.make("EfpProviderRead", { success: Schema.NullOr(ProviderProfile), error: ProviderFailure }),
  Rpc.make("EfpProviderSave", { payload: ProviderSave, success: ProviderProfile, error: ProviderFailure }),
  Rpc.make("EfpProviderActivate", { payload: { revision: Schema.String }, error: ProviderFailure }),
  Rpc.make("EfpProviderCatalog", {
    payload: { revision: Schema.String },
    success: ProviderCatalogResult,
    error: ProviderFailure,
  }),
  Rpc.make("EfpProviderCatalogSnapshot", {
    payload: { revision: Schema.String },
    success: Schema.NullOr(ProviderCatalogSnapshot),
    error: ProviderFailure,
  }),
  Rpc.make("EfpProviderConfigureAuto", {
    payload: { revision: Schema.String, calibrate: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal("continue")])) },
    success: ProviderAutoConfiguration,
    error: ProviderFailure,
  }),
  Rpc.make("EfpProviderProbe", {
    payload: { revision: Schema.String, modelId: Schema.String },
    error: ProviderFailure,
  }),
)
