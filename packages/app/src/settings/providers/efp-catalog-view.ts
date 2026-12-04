import type { ProviderCatalogSnapshot, ProviderModel } from "@opencode/schema/efp-desktop-provider"

/** Models returned by an explicit settings action for one saved revision. */
export type LiveProviderCatalog = {
  revision: string
  successfulSequence: number | null
  models: readonly ProviderModel[]
}

/** Ignores superseded reads for the same revision even when the wall clock changes. */
export function acceptProviderCatalogSnapshot(
  current: ProviderCatalogSnapshot | undefined,
  incoming: ProviderCatalogSnapshot,
) {
  if (current?.revision === incoming.revision && current.sequence >= incoming.sequence) return current
  return incoming
}

/** Keeps an explicit result when storage cannot establish an order, otherwise prefers the newer success. */
export function selectProviderCatalogModels(
  revision: string | undefined,
  live: LiveProviderCatalog | undefined,
  cached: ProviderCatalogSnapshot | undefined,
  invalidRevision?: string,
) {
  if (!revision || revision === invalidRevision) return []
  const saved = cached?.revision === revision ? cached : undefined
  if (
    live?.revision === revision &&
    (live.successfulSequence === null || (saved?.successfulSequence ?? -1) <= live.successfulSequence)
  )
    return live.models
  return saved?.models ?? []
}
