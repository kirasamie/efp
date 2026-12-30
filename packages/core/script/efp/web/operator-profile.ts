import { ProviderBudget, isLocalProviderUrl } from "@opencode/schema/efp-desktop-provider"
import { EfpDesktopAutoModels, EfpDesktopModelId, efpDesktopAutoEffort, efpDesktopEfforts } from "@opencode/schema/efp-desktop-runtime"
import { Redacted, Schema } from "effect"
import { validBudget } from "../../../../desktop/src/main/efp-provider/budget"
import { normalizeBaseUrl } from "../../../../desktop/src/main/efp-provider/model-policy"

/** Approved physical IDs come exclusively from priced entries. The browser never supplies a rate or destination. */
export const OperatorProfile = Schema.Struct({
  baseURL: Schema.String,
  key: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{8,4096}$/))),
  modelId: EfpDesktopModelId,
  autoModels: Schema.optionalKey(EfpDesktopAutoModels),
  autoWorkerModels: Schema.optionalKey(EfpDesktopAutoModels),
  autoReviewModels: Schema.optionalKey(EfpDesktopAutoModels),
  budget: ProviderBudget,
})
export type OperatorChat = ReturnType<typeof operatorChat>

/** A single operator-selected HTTPS endpoint, or an uncredentialed loopback model on this same server. */
export function operatorChat(profile: typeof OperatorProfile.Type) {
  const { baseURL, key, budget, modelId, autoModels, autoWorkerModels, autoReviewModels } = profile
  const destination = normalizeBaseUrl(baseURL)
  const local = isLocalProviderUrl(baseURL)
  if (
    !destination || baseURL !== destination ||
    (local ? key !== undefined : !key) ||
    !validBudget(budget) || budget.mediaUsdRate !== undefined
  ) throw new Error("Invalid operator profile.")
  const url = new URL(destination)
  if (local && (!Number(url.port) || ["4319", "4176"].includes(url.port)))
    throw new Error("Invalid local service.")
  const ids = budget.rates.map((item) => item.id)
  if (
    !ids.includes(modelId) ||
    ids.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,255}$/.test(id) ||
      id === "constructor" || id === "prototype" || efpDesktopAutoEffort(id)) ||
    efpDesktopEfforts.some(effort => {
      const decision = autoModels?.[effort]
      const worker = autoWorkerModels?.[effort]
      const review = autoReviewModels?.[effort]
      if (!decision) return !!(worker || review)
      return !ids.includes(decision) || (!!worker && !ids.includes(worker)) ||
        (!!review && (!ids.includes(review) || worker === review))
    })
  ) throw new Error("Invalid operator models.")
  return {
    selection: { modelId, modelIds: ids.filter(id => id !== modelId), autoModels, autoWorkerModels, autoReviewModels },
    endpoint: destination + "/chat/completions",
    key: key ? Redacted.make(key) : undefined,
    budget,
  }
}
