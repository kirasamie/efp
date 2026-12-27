import { createHash } from "node:crypto"
import type { ProviderDirectory, ProviderProfile, ProviderRouting } from "@opencode/schema/efp-desktop-provider"
import { efpDesktopEfforts, type EfpDesktopEffort } from "@opencode/schema/efp-desktop-runtime"

type Assignments = Partial<Record<EfpDesktopEffort, string>>
type Model = ProviderDirectory["models"][number]

/** A slot is stable even if a different profile has the same physical model ID. */
export type Connection = { readonly slot: number; readonly profile: ProviderProfile }

/** Generates a deterministic UUID-shaped lease for the complete approved configuration. */
function lease(data: string) {
  const digest = createHash("sha256").update(data).digest("hex")
  return [digest.slice(0, 8), digest.slice(8, 12), "4" + digest.slice(13, 16), "8" + digest.slice(17, 20), digest.slice(20, 32)].join("-")
}

/** Bind every saved override to its slot, endpoint and exact physical model, even in the first slot. */
function qualify(connection: Connection, modelId: string) {
  const hash = createHash("sha256").update(JSON.stringify([connection.profile.baseUrl, modelId])).digest("hex")
  const prefix = "efp" + (connection.slot + 1) + "-" + hash.slice(0, 24) + ":"
  return prefix + (prefix.length + modelId.length <= 256 ? modelId : hash)
}

/** A missing assignment inherits only an approved effort from the first matching connection. */
function defaultsFor(connections: readonly Connection[]): ProviderRouting {
  const decision: Assignments = {}
  const worker: Assignments = {}
  for (const effort of efpDesktopEfforts) {
    for (const connection of connections) {
      const id = connection.profile.autoModels?.[effort]
      if (!id) continue
      decision[effort] = qualify(connection, id)
      const assistant = connection.profile.autoWorkerModels?.[effort]
      if (assistant) worker[effort] = qualify(connection, assistant)
      break
    }
  }
  return { decision, worker, review: {} }
}

/** Only configured models can be selected. Retired overrides disable their level until explicitly repaired. */
export function planRoutes(connections: readonly Connection[], routing: ProviderRouting, generation: string) {
  const profiles = connections.map((entry) => entry.profile)
  const models: Model[] = []
  const byId = new Map<string, Model>()
  const targets = new Map<string, Model>()
  const runtimeIds = new Map<string, string>()
  for (const connection of connections) {
    const { name, revision, modelId, modelIds } = connection.profile
    for (const physical of [modelId, ...(modelIds ?? [])]) {
      if (!physical) continue
      const id = qualify(connection, physical)
      if (byId.has(id)) throw new Error("Ambiguous provider model")
      const model = { id, name, modelId: physical, revision }
      // Preserve old manual selections unless a physical ID itself occupies the reserved alias namespace.
      const runtimeId = connection.slot === 0 && !/^efp[1-4]-[a-f0-9]{24}:/.test(physical) ? physical : id
      targets.set(runtimeId, model)
      runtimeIds.set(id, runtimeId)
      models.push(model)
      byId.set(id, model)
    }
  }
  const defaults = defaultsFor(connections)
  const primary = profiles[0]
  const revision = primary && connections.length === 1 && connections[0]?.slot === 0 && !generation
    ? primary.revision
    : lease(JSON.stringify([connections.map(({ slot, profile }) => [slot, profile.revision]), generation, routing]))
  const directory: ProviderDirectory = { models, profiles, revision, routing, defaults }
  const autoModels: Assignments = {}
  const autoWorkerModels: Assignments = {}
  const autoReviewModels: Assignments = {}
  let valid = true
  for (const effort of efpDesktopEfforts) {
    const id = routing.decision[effort] ?? defaults.decision[effort]
    const chosen = id ? byId.get(id) : undefined
    const owner = chosen && connections.find(entry => entry.profile.revision === chosen.revision)
    const paired = owner && owner.profile.autoModels?.[effort] === chosen.modelId && owner.profile.autoWorkerModels?.[effort]
    const worker = routing.worker[effort] ?? (owner && paired ? qualify(owner, paired) : undefined)
    const review = routing.review[effort]
    if (!id && !review && !worker) continue
    if (!id || !owner || (worker && !byId.has(worker)) || (review && !byId.has(review))) {
      valid = false
      continue
    }
    autoModels[effort] = runtimeIds.get(id)
    if (worker) autoWorkerModels[effort] = runtimeIds.get(worker)
    if (review) autoReviewModels[effort] = runtimeIds.get(review)
  }
  const first = models[0]
  const source = profiles.find(profile => profile.revision === first?.revision) ?? primary
  const runtime = source ? {
    ...source, revision, modelId: first ? runtimeIds.get(first.id) ?? null : null, modelIds: [...targets.keys()].slice(1),
    autoModels, autoWorkerModels, autoReviewModels,
  } : null
  return { directory, targets, runtime, valid }
}
