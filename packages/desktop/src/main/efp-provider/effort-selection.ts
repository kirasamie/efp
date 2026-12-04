import { efpDesktopEfforts, type EfpDesktopEffort } from "@opencode/schema/efp-desktop-runtime"

/** Records the strongest behavior directly verified through the configured API. */
export interface VerifiedEffortCandidate {
  readonly id: string
  readonly deepest: EfpDesktopEffort
  readonly estimatedPrice?: number
}

/** Assigns distinct verified models, reserving eligible candidates for stricter bands first. */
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
  const assigned = new Map<string, VerifiedEffortCandidate>()
  const filled = new Set<EfpDesktopEffort>()
  for (const effort of [...efpDesktopEfforts].reverse()) {
    const position = efpDesktopEfforts.indexOf(effort)
    const model = ranked.find((candidate) =>
      !assigned.has(candidate.id) && efpDesktopEfforts.indexOf(candidate.deepest) >= position,
    )
    if (!model) continue

    filled.add(effort)
    assigned.set(model.id, model)
  }
  const byStrength = ranked.filter((candidate) => assigned.get(candidate.id) === candidate).sort((a, b) =>
    efpDesktopEfforts.indexOf(a.deepest) - efpDesktopEfforts.indexOf(b.deepest),
  )
  const modelIds: string[] = []
  for (const [position, effort] of efpDesktopEfforts.entries()) {
    if (!filled.has(effort)) continue
    const model = byStrength.shift()
    if (!model) continue

    autoModels[effort] = model.id
    modelIds.push(model.id)
    const preceding = efpDesktopEfforts[position - 1]
    const worker = preceding && autoModels[preceding]
    if (worker) autoWorkerModels[effort] = worker
  }
  return { autoModels, autoWorkerModels, modelIds }
}
