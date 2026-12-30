import { randomUUID } from "node:crypto"
import {
  ProviderBudget, ProviderRouting, type ProviderDirectory, type ProviderFailure, type ProviderRoutingSave,
} from "@opencode/schema/efp-desktop-provider"
import { Clock, Effect, Option, Redacted, Schema, Semaphore } from "effect"
import { DesktopProvider } from "./service"
import { planRoutes, type Connection } from "./routes"
import { normalizeBaseUrl } from "./model-policy"
import type { MediaFailure, MediaHost } from "./media"
import type { BudgetLedger } from "./budget-ledger"
import { budgetedChat, budgetedMedia, validBudget } from "./budget"
import { agentProfiles } from "./agent-profiles"
import type { AgentProfileStore } from "./agent-profile-store"
import { checkRoles, effectiveRoles } from "./agent-selection"

/** Storage for authenticated user choices, independent of each provider's credential. */
export interface RoutingStore {
  readonly read: () => Effect.Effect<Redacted.Redacted<string> | null, ProviderFailure>
  readonly write: (data: Redacted.Redacted<string>) => Effect.Effect<void, ProviderFailure>
}

const decodeRoutes = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  generation: Schema.String,
  routing: ProviderRouting,
  budget: Schema.optionalKey(ProviderBudget),
})), { onExcessProperty: "error" })
const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))
const stale = Effect.fail<ProviderFailure>("stale-profile")
const invalid = Effect.fail<ProviderFailure>("invalid-input")

/** Bind each public lease and model to exactly one connection. No failure retries another endpoint. */
export const makePool = Effect.fnUntraced(function* (
  slots: readonly DesktopProvider.Service["Service"][],
  store: RoutingStore,
  control?: {
    readonly ledger: BudgetLedger
    readonly confirm: MediaHost["confirm"]
    readonly video?: MediaHost["video"]
    readonly profiles?: AgentProfileStore
  },
) {
  // Four broker calls may run in parallel. Mutations wait for admissions already in progress.
  const gate = yield* Semaphore.make(4)
  const exclusive = gate.withPermits(4)

  const list = Effect.gen(function* () {
    const connections: Connection[] = []
    for (const [slot, service] of slots.entries()) {
      const profile = yield* service.read()
      if (profile) connections.push({ slot, profile })
    }
    if (new Set(connections.map(c => c.profile.revision)).size !== connections.length) return yield* invalid
    return connections
  })

  /** Validate all participating records before deriving a route that may send context to a second API. */
  const inspect = Effect.fnUntraced(function* (verifySingle: boolean) {
    const connections = yield* list
    const saved = yield* store.read()
    const state = saved ? Option.getOrUndefined(decodeRoutes(Redacted.value(saved))) : {
      routing: { decision: {}, worker: {}, review: {} }, generation: "", budget: undefined,
    }
    if (!state || (state.budget && (!control || !validBudget(state.budget))))
      return yield* Effect.fail<ProviderFailure>("storage-unavailable")
    if (verifySingle || connections.length > 1 || saved) {
      for (const connection of connections) {
        const verify = slots[connection.slot]?.verify
        if (!verify) return yield* invalid
        yield* verify(connection.profile.revision)
      }
    }
    return yield* Effect.try({
      try: () => ({ ...planRoutes(connections, state.routing, state.generation), connections, budget: state.budget }),
      catch: (): ProviderFailure => "invalid-input",
    })
  })

  const view = inspect(false)

  /** Look up by trusted revision, never by URL, display name or array index supplied by the UI. */
  const lookup = Effect.fnUntraced(function* (revision: string) {
    const connection = (yield* list).find(c => c.profile.revision === revision)
    const service = connection && slots[connection.slot]
    if (!service) return yield* stale
    return service
  })

  /** Receipts are only read for settings, not for each model request. They never enter provider metadata. */
  const describe = (directory: ReturnType<typeof planRoutes>["directory"], budget?: ProviderBudget) =>
    Effect.try({
      try: () => budget && control ? { ...directory, budget, spending: control.ledger.recent(budget) } : directory,
      catch: (): ProviderFailure => "storage-unavailable",
    })

  /** Read only the catalog revisions from the verified connection list, never a second unverified profile. */
  const facts = Effect.fnUntraced(function* (
    { directory, connections }: { directory: ProviderDirectory; connections: readonly Connection[] }, budget?: ProviderBudget,
  ) {
    const snapshots = yield* Effect.forEach(connections, ({ slot, profile }) => slots[slot].snapshot(profile.revision))
    const now = yield* Clock.currentTimeMillis
    return { directory, budget, snapshots: snapshots.filter(item => item !== null), now }
  })

  const saveRouting = Effect.fnUntraced(function* (input: ProviderRoutingSave) {
    const current = yield* inspect(true)
    if (input.expectedRevision !== current.directory.revision) return yield* stale
    const generation = randomUUID()
    const next = planRoutes(current.connections, input.routing, generation)
    if (!next.valid || !next.runtime) return yield* invalid
    const budget = input.budget === undefined ? current.budget : input.budget ?? undefined
    if (budget) {
      if (!control || !validBudget(budget) ||
          budget.rates.some(rate => !next.directory.models.some(model => model.id === rate.id)))
        return yield* invalid
      yield* Effect.try({ try: control.ledger.prepare, catch: (): ProviderFailure => "storage-unavailable" })
    }
    if (input.checks?.length) {
      if (new Set(input.checks.map(item => item.effort)).size !== input.checks.length) return yield* invalid
      const source = yield* facts(current, budget)
      for (const check of input.checks) {
        const roles = effectiveRoles(current.directory, input.routing, check.effort)
        const result = checkRoles(source, check, roles)
        if (result.proposal?.proof !== check.proof) return yield* stale
      }
    }
    const encoded = JSON.stringify({ generation, routing: input.routing, budget })
    if (Buffer.byteLength(encoded) > 8192) return yield* invalid
    const result = yield* describe(next.directory, budget)
    yield* store.write(Redacted.make(encoded))
    return result
  })

  return DesktopProvider.Service.of({
    read: () => gate.withPermit(view.pipe(Effect.map(value => value.runtime))),
    directory: () => gate.withPermit(view.pipe(Effect.flatMap(value => describe(value.directory, value.budget)))),
    saveRouting: input => exclusive(saveRouting(input)),
    agentProfiles: input => exclusive(Effect.gen(function* () {
      const current = yield* inspect(true)
      if (input.expectedRevision !== current.directory.revision) return yield* stale
      if (!control?.profiles) return yield* Effect.fail<ProviderFailure>("unavailable")
      return yield* agentProfiles(control.profiles, input, facts(current, current.budget))
    })),
    save: input => exclusive(Effect.gen(function* () {
      const connections = yield* list
      const previous = connections.find(c => c.profile.revision === input.expectedRevision)
      if (input.expectedRevision !== null && !previous) return yield* stale
      const slot = previous?.slot ?? slots.findIndex((_, i) => !connections.some(c => c.slot === i))
      const service = slots[slot]
      if (!service) return yield* invalid
      const url = normalizeBaseUrl(input.baseUrl)
      if (!url || connections.some(c => c.slot !== slot && c.profile.baseUrl === url)) return yield* invalid
      return yield* service.save(input)
    })),
    catalog: revision => gate.withPermit(lookup(revision).pipe(Effect.flatMap(s => s.catalog(revision)))),
    snapshot: revision => lookup(revision).pipe(Effect.flatMap(s => s.snapshot(revision))),
    configureAuto: (revision, calibrate) => exclusive(lookup(revision).pipe(Effect.flatMap(s => s.configureAuto(revision, calibrate)))),
    probe: (revision, modelId) => lookup(revision).pipe(Effect.flatMap(s => s.probe(revision, modelId))),
    refreshCatalogIfDue: Effect.forEach(slots, service =>
      gate.withPermit(service.refreshCatalogIfDue.pipe(Effect.catch(() => Effect.void))), { discard: true }),
    receiveVideo: (revision, receipt) => gate.withPermit(Effect.gen(function* () {
      const current = yield* view.pipe(Effect.mapError((): MediaFailure => "stale-profile"))
      if (current.directory.revision !== revision) return false
      return yield* Effect.try({
        try: () => control?.video?.received(receipt) === true,
        catch: (): MediaFailure => "unconfirmed",
      })
    })),
    // Pin the whole directory through consent and dispatch. A different chat provider may own the turn.
    media: (revision, input, signal, confirm) => gate.withPermit(Effect.gen(function* () {
      const current = yield* view.pipe(Effect.mapError((): MediaFailure => "stale-profile"))
      if (current.directory.revision !== revision) return yield* Effect.fail<MediaFailure>("stale-profile")
      const connections = yield* list.pipe(Effect.mapError((): MediaFailure => "stale-profile"))
      const targets = connections.filter(({ slot, profile }) => profile.hasKey && profile.baseUrl === slots[slot]?.mediaOrigin)
      const target = targets.length === 1 ? targets[0] : undefined
      const run = target && slots[target.slot]?.media
      if (!target || !run) return yield* Effect.fail<MediaFailure>("not-configured")
      // A retrieval can only consume a previously sealed ticket, even with no remaining chat budget.
      if (current.budget && !input.resume) {
        if (!control) return yield* Effect.fail<MediaFailure>("budget-blocked")
        return yield* budgetedMedia(control.ledger, current.budget, run, target.profile.revision, input, signal,
          confirm ?? control.confirm)
      }
      return yield* run(target.profile.revision, input, signal, confirm)
    })),
    complete: (revision, modelId, body, signal, context, onDispatch) => gate.withPermit(Effect.gen(function* () {
      const snapshot = yield* view
      if (snapshot.directory.revision !== revision) return yield* stale
      const target = snapshot.targets.get(modelId)
      const value = Option.getOrUndefined(decodeBody(body))
      if (!target || !value || value.model !== modelId) return yield* invalid
      const service = yield* lookup(target.revision)
      const request = { ...value, model: target.modelId }
      const send = (payload: string, admit?: () => void) =>
        service.complete(target.revision, target.modelId, payload, signal, context, () => {
          admit?.()
          onDispatch?.()
        })
      if (snapshot.budget) {
        if (!control) return yield* Effect.fail("budget-unavailable" as const)
        return yield* budgetedChat(control.ledger, snapshot.budget, context, target.id, request, send)
      }
      return yield* send(JSON.stringify(request))
    })),
  })
})
