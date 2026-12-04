import { efpDesktopEfforts, type EfpDesktopEffort } from "@opencode/schema/efp-desktop-runtime"

/** Records the strongest behavior directly verified through the configured API. */
export interface VerifiedEffortCandidate {
  readonly id: string
  readonly deepest: EfpDesktopEffort
  readonly estimatedPrice?: number
}

/** Prefers the least expensive verified model, using a stable ID tie-breaker within each band. */
export function selectVerifiedEfforts(candidates: readonly VerifiedEffortCandidate[]) {
  const ranked = [...candidates].sort((a, b) => {
    if (a.estimatedPrice !== undefined && b.estimatedPrice !== undefined) {
      const byPrice = a.estimatedPrice - b.estimatedPrice
      if (byPrice) return byPrice
    } else if (a.estimatedPrice !== b.estimatedPrice) {
      return a.estimatedPrice === undefined ? 1 : -1
    }
    return a.id.localeCompare(b.id)
  })

  const autoModels: Partial<Record<EfpDesktopEffort, string>> = {}
  const autoWorkerModels: Partial<Record<EfpDesktopEffort, string>> = {}
  const modelIds = new Set<string>()
  for (const [position, effort] of efpDesktopEfforts.entries()) {
    const model = ranked.find((candidate) => efpDesktopEfforts.indexOf(candidate.deepest) >= position)
    if (!model) continue
    autoModels[effort] = model.id
    modelIds.add(model.id)
    const preceding = efpDesktopEfforts[position - 1]
    const worker = preceding && autoModels[preceding]
    if (worker && worker !== model.id) autoWorkerModels[effort] = worker
  }
  return { autoModels, autoWorkerModels, modelIds: [...modelIds] }
}
