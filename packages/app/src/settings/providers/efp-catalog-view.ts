import type { ProviderCatalogSnapshot, ProviderModel } from "@opencode/schema/efp-desktop-provider"

/** Models returned by an explicit settings action for one saved revision. */
export type LiveProviderCatalog = { revision: string; startedAt: number; models: readonly ProviderModel[] }

/** Picks suggestions only for the current connection and prefers a newer successful read. */
export function selectProviderCatalogModels(
  revision: string | undefined,
  live: LiveProviderCatalog | undefined,
  cached: ProviderCatalogSnapshot | undefined,
  invalidRevision?: string,
) {
  if (!revision || revision === invalidRevision) return []
  const saved = cached?.revision === revision ? cached : undefined
  if (live && live.revision === revision && (saved?.refreshedAt ?? 0) <= live.startedAt) return live.models
  return saved?.models ?? []
}
