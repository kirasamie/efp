import { createHash } from "node:crypto"
import type {
  ProviderAgentCheck, ProviderAgentLibrary, ProviderBudget, ProviderCatalogSnapshot, ProviderDirectory, ProviderModel,
  ProviderProfile, ProviderRouting,
} from "@opencode/schema/efp-desktop-provider"
import { efpDesktopEfforts, type EfpDesktopEffort } from "@opencode/schema/efp-desktop-runtime"
import { WorkflowModelPricing } from "@opencode/schema/efp-workflow-budget"
import { priced, scaled } from "@opencode/util/efp-budget"
import { Schema } from "effect"

type Proposal = NonNullable<ProviderAgentLibrary["proposal"]>
type Fact = Proposal["facts"][number]
type Candidate = {
  readonly profile: ProviderProfile
  readonly modelId: string
  readonly fact: Fact
  readonly catalog: ProviderModel
}
type Selection = { readonly proposal: Proposal; readonly issue?: never } |
  { readonly issue: "no-match" | "catalog" | "budget"; readonly proposal?: never }
export type Roles = Pick<Proposal, "decision" | "worker" | "review">
export type Facts = {
  readonly directory: ProviderDirectory
  readonly budget?: ProviderBudget
  readonly snapshots: readonly ProviderCatalogSnapshot[]
  readonly now: number
}

const isPrice = Schema.is(WorkflowModelPricing)

/** Only admit explicitly declared tool support or the same connection's successful tool calibration. */
function capable(model: ProviderModel, profile: ProviderProfile) {
  const support = model.capabilities?.tools
  if (model.offline || model.conflicting || (model.type && model.type !== "chat") ||
    (model.inputModalities && !model.inputModalities.includes("text")) ||
    (model.outputModalities && !model.outputModalities.includes("text")) ||
    support === "rejected" || support === "ignored") return false
  return (model.type === "chat" && support === "supported") ||
    (profile.assignmentMode === "automatic" && profile.policyVersion === "calibration:efforts-v2" &&
      Object.values(profile.autoModels ?? {}).includes(model.id))
}

/** A saved limit governs a full physical request. Actual chat balances stay in the broker's ledger. */
function candidateBudget(budget: ProviderBudget, id: string, model: ProviderModel, minimum: number) {
  const rate = budget.rates.find(item => item.id === id)
  if (!rate || rate.contextTokens < minimum || (model.contextLength && rate.contextTokens > model.contextLength) ||
    (model.maxCompletionTokens && rate.outputTokens > model.maxCompletionTokens) ||
    priced(rate.pricing, rate.contextTokens, rate.outputTokens) > scaled(budget.limit, 1_000_000)) return
  return rate
}

function choices(source: Facts, check: ProviderAgentCheck) {
  const { directory, snapshots, now, budget } = source
  const { rules } = check
  const eligible: Candidate[] = []
  const missing = new Set<string>()
  const blocked = new Set<string>()
  for (const profile of directory.profiles) {
    const snapshot = snapshots.find(item => item.revision === profile.revision)
    const fresh = snapshot && snapshot.refreshedAt !== null && snapshot.lastFailure === null &&
      snapshot.attemptedAt === snapshot.refreshedAt && snapshot.successfulSequence === snapshot.sequence &&
      snapshot.refreshedAt <= now && now < snapshot.nextAttemptAt && now - snapshot.refreshedAt < 86_400_000
    for (const { id, revision, modelId } of directory.models) {
      if (revision !== profile.revision) continue
      if (!fresh) {
        missing.add(id)
        continue
      }
      const rows = snapshot.models.filter(item => item.id === modelId)
      const model = rows.length === 1 ? rows[0] : undefined
      if (!model || !capable(model, profile) || (rules.uncensoredOnly && model.uncensored !== true) ||
        (model.contextLength ?? 0) < rules.minContext || (model.contextLength ?? 0) > 100_000_000) continue
      const rate = budget && candidateBudget(budget, id, model, rules.minContext)
      if (budget && !rate) {
        blocked.add(id)
        continue
      }
      const pricing = rate?.pricing ?? (isPrice(model.textPrice) ? model.textPrice : undefined)
      const fact: Fact = {
        id, uncensored: model.uncensored === true,
        ...(model.contextLength && { contextLength: model.contextLength }),
        ...(pricing && { pricing }),
      }
      eligible.push({ profile, modelId, fact, catalog: model })
    }
  }
  return { eligible, missing, blocked }
}

/** Compare the same 3:1 input/output mix as calibration, only when every price is known in one currency. */
function rank(candidates: Candidate[]) {
  const currency = candidates[0]?.fact.pricing?.currency
  if (!currency || !candidates.every(item => item.fact.pricing?.currency === currency)) return candidates
  const cost = ({ fact }: Candidate) => fact.pricing ? fact.pricing.inputPerMillion * 3 + fact.pricing.outputPerMillion : 0
  return candidates.toSorted((a, b) => cost(a) - cost(b))
}

function paired(directory: ProviderDirectory, decision: string, effort: EfpDesktopEffort) {
  const model = directory.models.find(item => item.id === decision)
  const owner = model && directory.profiles.find(item => item.revision === model.revision)
  if (!owner || owner.autoModels?.[effort] !== model.modelId) return
  const worker = owner.autoWorkerModels?.[effort]
  return worker && directory.models.find(item => item.revision === owner.revision && item.modelId === worker)?.id
}

/** Resolve the same implicit worker as planRoutes. Persist the effective IDs, never a floating default. */
export function effectiveRoles(directory: ProviderDirectory, routing: ProviderRouting, effort: EfpDesktopEffort): Roles | undefined {
  const decision = routing.decision[effort] ?? directory.defaults.decision[effort]
  if (!decision) return
  const worker = routing.worker[effort] ?? paired(directory, decision, effort)
  const review = routing.review[effort]
  return { decision, ...(worker && { worker }), ...(review && { review }) }
}

/** Fingerprint the displayed facts and effective rates. Re-reading the catalog is safe when nothing relevant changed. */
function proposal(source: Facts, check: ProviderAgentCheck, decision: Candidate, worker?: Candidate, review?: Candidate): Selection {
  const { effort, rules } = check
  const roles = {
    decision: decision.fact.id,
    ...(worker && { worker: worker.fact.id }),
    ...(review && { review: review.fact.id }),
  }
  const models = Array.from(new Set([decision, ...(worker ? [worker] : []), ...(review ? [review] : [])]))
  const facts = models.map(item => item.fact)
  const basis = [
    source.directory.revision, effort, rules.minContext, rules.uncensoredOnly, rules.requireWorker, rules.independentReview,
    roles, facts, source.budget?.limit,
    models.map(item => [item.catalog.textPrice, item.catalog.maxCompletionTokens,
      source.budget?.rates.find(rate => rate.id === item.fact.id)]),
  ]
  const proof = createHash("sha256").update(JSON.stringify(basis)).digest("hex")
  return { proposal: { effort, rules, ...roles, facts, proof } }
}

/** Check the exact manual draft or saved profile without choosing a replacement for any retired role. */
export function checkRoles(source: Facts, check: ProviderAgentCheck, roles?: Roles): Selection {
  if (!roles || (!roles.worker && paired(source.directory, roles.decision, check.effort))) return { issue: "no-match" }
  const { eligible, missing, blocked } = choices(source, check)
  const ids = [roles.decision, roles.worker, roles.review]
  if (ids.some(id => id && missing.has(id))) return { issue: "catalog" }
  if (ids.some(id => id && blocked.has(id))) return { issue: "budget" }
  const [decision, worker, review] = ids.map(id => eligible.find(item => item.fact.id === id))
  if (!decision || (roles.worker && !worker) || (roles.review && !review) ||
    (check.rules.requireWorker && (!worker || worker.modelId === decision.modelId)) ||
    (check.rules.independentReview && (!review || review.modelId === decision.modelId || review.modelId === worker?.modelId)))
    return { issue: "no-match" }
  return proposal(source, check, decision, worker, review)
}

/** Search complete teams, keeping the approved effort class for decisions and reviewers. */
export function recommend(source: Facts, check: ProviderAgentCheck): Selection {
  const { effort, rules } = check
  const { eligible, missing, blocked } = choices(source, check)
  const previous = efpDesktopEfforts[efpDesktopEfforts.indexOf(effort) - 1]
  const leads = rank(eligible.filter(item => item.profile.autoModels?.[effort] === item.modelId))
  const workers = rank(eligible.filter(item => item.profile.autoWorkerModels?.[effort] === item.modelId ||
    (previous && item.profile.autoModels?.[previous] === item.modelId)))
  for (const decision of leads) {
    const pair = paired(source.directory, decision.fact.id, effort)
    const options = rules.requireWorker ? workers.filter(item => item.modelId !== decision.modelId)
      : pair ? eligible.filter(item => item.fact.id === pair) : [undefined]
    for (const worker of options) {
      if (!rules.independentReview) return proposal(source, check, decision, worker)
      const review = leads.find(item => item.modelId !== decision.modelId && item.modelId !== worker?.modelId)
      if (review) return proposal(source, check, decision, worker, review)
    }
  }
  return { issue: missing.size ? "catalog" : blocked.size ? "budget" : "no-match" }
}
