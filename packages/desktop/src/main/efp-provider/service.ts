export * as DesktopProvider from "./service"

import { randomUUID } from "node:crypto"
import {
  isLocalProviderUrl,
  ProviderAdditionalModels,
  ProviderAssignmentMode,
  ProviderKind,
  type ProviderAutoConfiguration,
  type ProviderCatalogResult,
  type ProviderCatalogSnapshot,
  type ProviderCatalogSnapshotData,
  type ProviderDirectory,
  type ProviderAgentRequest,
  type ProviderAgentLibrary,
  type ProviderRoutingSave,
  type ProviderFailure,
  type ProviderModel,
  type ProviderProfile,
  type ProviderSave,
} from "@opencode/schema/efp-desktop-provider"
import { EfpDesktopAutoModels, efpDesktopAutoEffort, efpDesktopEfforts } from "@opencode/schema/efp-desktop-runtime"
import { Clock, Context, Effect, Layer, Option, Redacted, Schema, Semaphore, type Types } from "effect"

import { calibrateCatalogModel, catalogModels, completionHeaders, probeModel } from "./transport"
import { selectVerifiedEfforts, type VerifiedEffortCandidate } from "./effort-selection"
import { protectCompletionResponse } from "./broker-response"
import { normalizeBaseUrl, resolveDesktopAutoProfile, type DesktopAutoPolicy } from "./model-policy"
import { catalogFailure, catalogSuccess, refreshCatalogSnapshot } from "./catalog-refresh"
import type { MediaAdapter, MediaFailure, MediaOperation, VideoReceipt } from "./media"
import { BudgetBlock, type BudgetContext } from "./budget-ledger"
import type { CompletionFailure } from "./budget"

const StoredCredential = Schema.fromJsonString(
  Schema.Struct({
    key: Schema.NullOr(Schema.String),
    kind: ProviderKind,
    baseUrl: Schema.String,
    modelId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    modelIds: Schema.optionalKey(ProviderAdditionalModels),
    autoModels: Schema.optionalKey(EfpDesktopAutoModels),
    autoWorkerModels: Schema.optionalKey(EfpDesktopAutoModels),
    assignmentMode: Schema.optionalKey(ProviderAssignmentMode),
    policyVersion: Schema.optionalKey(Schema.String),
    revision: Schema.optionalKey(Schema.String),
  }),
)

const decodeKind = Schema.decodeUnknownOption(ProviderKind)

const decodeCredential = Schema.decodeUnknownEffect(StoredCredential)

const calibrationVersion = "calibration:efforts-v2"

const legacyCalibrationVersion = "calibration:tools-v1"

const decodeAutoModels = Schema.decodeUnknownOption(EfpDesktopAutoModels, { onExcessProperty: "error" })

const efforts = efpDesktopEfforts

/** Stores public metadata and the encrypted key together as one replacement. */
export interface ProviderRecord {
  readonly profile: ProviderProfile
  readonly encrypted: Uint8Array
}

/** Limits storage, cryptography and HTTP access to injected main-process implementations. */
export class Dependencies extends Context.Service<
  Dependencies,
  {
    readonly read: () => Effect.Effect<ProviderRecord | null, ProviderFailure>
    readonly write: (record: ProviderRecord) => Effect.Effect<void, ProviderFailure>
    readonly encrypt: (key: Redacted.Redacted<string>) => Effect.Effect<Uint8Array, ProviderFailure>
    readonly decrypt: (encrypted: Uint8Array) => Effect.Effect<Redacted.Redacted<string>, ProviderFailure>
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>
    /** A local adapter owns its provider-specific policy and native approvals. */
    readonly media?: MediaAdapter
    readonly autoPolicy?: (baseUrl: string) => DesktopAutoPolicy | undefined
    readonly catalogStore?: {
      readonly read: (revision: string) => Effect.Effect<ProviderCatalogSnapshot | null, ProviderFailure>
      readonly replace: (snapshot: ProviderCatalogSnapshotData) => Effect.Effect<void, ProviderFailure>
    }
  }
>()("EFP/DesktopProviderDependencies") {}

/** Runs approved operations for a standalone connection or the Desktop connection pool. */
export class Service extends Context.Service<
  Service,
  {
    /** Reads one profile or the runtime selection for the entire pool. */
    readonly read: () => Effect.Effect<(ProviderProfile & { readonly autoReviewModels?: EfpDesktopAutoModels }) | null, ProviderFailure>
    /** Lists editable public profiles separately from the active broker configuration. */
    readonly directory?: () => Effect.Effect<ProviderDirectory, ProviderFailure>
    /** Saves only approved routes against the expected aggregate revision. */
    readonly saveRouting?: (input: ProviderRoutingSave) => Effect.Effect<ProviderDirectory, ProviderFailure>
    readonly agentProfiles?: (input: ProviderAgentRequest) => Effect.Effect<ProviderAgentLibrary, ProviderFailure>
    /** Checks sealed provider metadata before it can affect a cross-connection assignment. */
    readonly verify?: (revision: string) => Effect.Effect<void, ProviderFailure>
    /** The exact endpoint recognized by this connection's media adapter, if installed. */
    readonly mediaOrigin?: string
    /** Perform one media operation without handing the key to the sidecar or renderer. */
    readonly media?: MediaOperation
    /** Forget only a locally verified delivery. This operation never contacts the provider. */
    readonly receiveVideo?: (revision: string, receipt: VideoReceipt) => Effect.Effect<boolean, MediaFailure>
    /** Replaces a profile and checks that a retained key stays at its saved destination. */
    readonly save: (input: ProviderSave) => Effect.Effect<ProviderProfile, ProviderFailure>
    /** Loads selectable model IDs from the saved API. */
    readonly catalog: (revision: string) => Effect.Effect<ProviderCatalogResult, ProviderFailure>
    /** Reads the last attempt and successful catalog for the current profile revision. */
    readonly snapshot: (revision: string) => Effect.Effect<ProviderCatalogSnapshot | null, ProviderFailure>
    /** Refreshes a due snapshot without changing the saved connection or assignments. */
    readonly refreshCatalogIfDue: Effect.Effect<void, ProviderFailure>
    /** Refreshes an Auto profile and runs bounded probes only when calibration was explicitly requested. */
    readonly configureAuto: (revision: string, calibrate?: boolean | "continue") => Effect.Effect<ProviderAutoConfiguration, ProviderFailure>
    /** Runs one fixed, bounded completion against the saved API. */
    readonly probe: (revision: string, modelId: string) => Effect.Effect<void, ProviderFailure>
    /** Runs an admitted chat request using a model bound to the saved endpoint. */
    readonly complete: (
      revision: string,
      modelId: string,
      body: string,
      signal: AbortSignal,
      context?: BudgetContext,
      admit?: () => void,
    ) => Effect.Effect<Response, CompletionFailure>
  }
>()("EFP/DesktopProvider") {}

/** Creates independent write locks and calibration state for one connection. */
export const make = Effect.gen(function* () {
    const deps = yield* Dependencies
    const writes = yield* Semaphore.make(1)
    const catalogReads = yield* Semaphore.make(1)

    let calibrationCursor: {
      revision: string
      attempted: ReadonlySet<string>
      verified: readonly VerifiedEffortCandidate[]
    } | undefined

    // One approval spans at most two batches from the same catalog, never a new probe cycle.
    let continuation: {
      revision: string
      models: readonly ProviderModel[]
      exhausted?: ProviderAutoConfiguration
    } | undefined

    // An absent policy preserves calibration. An explicitly empty endpoint revokes every Auto route.
    const revocation = (baseUrl: string) => {
      const policy = deps.autoPolicy?.(baseUrl)

      if (policy && efforts.every((effort) => policy.classes[effort].length === 0))
        return resolveDesktopAutoProfile(policy, [])
    }

    /** Seals assignments from either the user's manual profile or the verified server-side policy. */
    const save = Effect.fnUntraced(function* (
      input: ProviderSave,
      resolved?: ReturnType<typeof resolveDesktopAutoProfile>,
    ) {
      const baseUrl = normalizeBaseUrl(input.baseUrl)
      const name = input.name.trim() || (baseUrl ? URL.parse(baseUrl)?.hostname : undefined)
      const modelId = input.modelId?.trim() || null
      const automatic = input.assignmentMode === "automatic"

      if (
        automatic &&
        (modelId !== null ||
          input.modelIds?.length ||
          Object.keys(input.autoModels ?? {}).length ||
          Object.keys(input.autoWorkerModels ?? {}).length)
      )
        return yield* Effect.fail<ProviderFailure>("invalid-input")

      if (!baseUrl || !name || name.length > 120 || Option.isNone(decodeKind(input.kind)) || (modelId !== null && !validModelId(modelId)))
        return yield* Effect.fail<ProviderFailure>("invalid-input")

      const key = input.key?.trim()

      if (input.key !== null && (!key || !/^[!-~]{1,2048}$/.test(key)))
        return yield* Effect.fail<ProviderFailure>("invalid-input")
      const previous = yield* deps.read()

      if ((previous?.profile.revision ?? null) !== input.expectedRevision)
        return yield* Effect.fail<ProviderFailure>("stale-profile")

      const sameConnection = previous?.profile.baseUrl === baseUrl &&
        (previous.profile.kind === input.kind || input.kind === "custom")

      const retained = key === undefined && sameConnection && previous ? yield* credential(previous) : undefined
      const nextKey = key ?? (retained?.key ? Redacted.value(retained.key) : null)

      if (nextKey === null && !isLocalProviderUrl(baseUrl)) return yield* Effect.fail<ProviderFailure>("key-required")

      const previousProfile = sameConnection ? previous?.profile : undefined
      const preserved = automatic && retained?.assignmentMode === "automatic" ? retained : undefined
      const catalogPolicy = (automatic ? revocation(baseUrl) : undefined) ?? resolved ?? preserved
      const additional = catalogPolicy?.modelIds ?? input.modelIds?.map((id) => id.trim()) ?? []

      if (additional.length > 15 || additional.some((id) => !validModelId(id)))
        return yield* Effect.fail<ProviderFailure>("invalid-input")
      const modelIds = Array.from(new Set(additional.filter((id) => id !== modelId)))
      const assignments = decodeAutoModels(catalogPolicy?.autoModels ?? input.autoModels ?? {})
      const workers = decodeAutoModels(catalogPolicy?.autoWorkerModels ?? input.autoWorkerModels ?? {})

      if (Option.isNone(assignments) || Option.isNone(workers))
        return yield* Effect.fail<ProviderFailure>("invalid-input")
      const autoModels = assignments.value
      const autoWorkerModels = workers.value
      const approved = new Set([modelId, ...modelIds])

      if (
        efforts.some((effort) => {
          const assigned = autoModels[effort]
          const worker = autoWorkerModels[effort]

          return (
            (assigned !== undefined && !approved.has(assigned)) ||
            (worker !== undefined && (assigned === undefined || !approved.has(worker)))
          )
        })
      )
        return yield* Effect.fail<ProviderFailure>("invalid-input")

      const policyVersion = catalogPolicy?.policyVersion

      if (
        resolved && previousProfile && preserved &&
        preserved.policyVersion === policyVersion &&
        preserved.modelIds.length === modelIds.length &&
        modelIds.every((id) => preserved.modelIds.includes(id)) &&
        efforts.every((effort) =>
          preserved.autoModels?.[effort] === autoModels[effort] &&
          preserved.autoWorkerModels?.[effort] === autoWorkerModels[effort],
        )
      ) return previousProfile

      let manualDraft: ProviderProfile["manualDraft"]

      if (automatic && previousProfile) {
        if (previousProfile.assignmentMode === "automatic") manualDraft = previousProfile.manualDraft
        else {
          const draft: Types.Mutable<NonNullable<ProviderProfile["manualDraft"]>> = { modelId: previousProfile.modelId }

          if (previousProfile.modelIds) draft.modelIds = previousProfile.modelIds

          if (previousProfile.autoModels) draft.autoModels = previousProfile.autoModels

          if (previousProfile.autoWorkerModels) draft.autoWorkerModels = previousProfile.autoWorkerModels
          manualDraft = draft
        }
      }

      const revision = randomUUID()

      const envelope = JSON.stringify({
        key: nextKey,
        kind: input.kind,
        baseUrl,
        modelId,
        modelIds,
        autoModels,
        autoWorkerModels,
        assignmentMode: input.assignmentMode,
        policyVersion,
        revision,
      })

      if (envelope.length > 8_192) return yield* Effect.fail<ProviderFailure>("invalid-input")
      const encrypted = yield* deps.encrypt(Redacted.make(envelope))

      const profile: Types.Mutable<ProviderProfile> = {
        kind: input.kind,
        name,
        baseUrl,
        modelId,
        hasKey: nextKey !== null,
        revision,
      }

      if (modelIds.length) profile.modelIds = modelIds

      if (efforts.some((effort) => autoModels[effort] !== undefined)) profile.autoModels = autoModels

      if (efforts.some((effort) => autoWorkerModels[effort] !== undefined)) profile.autoWorkerModels = autoWorkerModels

      if (input.assignmentMode) profile.assignmentMode = input.assignmentMode

      if (policyVersion) profile.policyVersion = policyVersion

      if (manualDraft) profile.manualDraft = manualDraft

      yield* deps.write({ profile, encrypted })

      return profile
    })

    const configured = Effect.fnUntraced(function* (revision: string) {
      const record = yield* deps.read()

      if (!record) return yield* Effect.fail<ProviderFailure>("not-configured")

      if (record.profile.revision !== revision) return yield* Effect.fail<ProviderFailure>("stale-profile")

      if (normalizeBaseUrl(record.profile.baseUrl) !== record.profile.baseUrl)
        return yield* Effect.fail<ProviderFailure>("invalid-input")

      return record
    })

    const credential = Effect.fnUntraced(function* (record: ProviderRecord) {
      const sealed = yield* deps.decrypt(record.encrypted)

      const value = yield* decodeCredential(Redacted.value(sealed)).pipe(
        Effect.mapError((): ProviderFailure => "storage-unavailable"),
      )

      if (
        value.kind !== record.profile.kind ||
        value.baseUrl !== record.profile.baseUrl ||
        value.assignmentMode !== record.profile.assignmentMode ||
        value.policyVersion !== record.profile.policyVersion ||
        (value.revision !== undefined && value.revision !== record.profile.revision) ||
        (value.key === null
          ? record.profile.hasKey || !isLocalProviderUrl(value.baseUrl)
          : !record.profile.hasKey || !/^[!-~]{1,2048}$/.test(value.key))
      )
        return yield* Effect.fail<ProviderFailure>("storage-unavailable")
      // Check the sealed routing data before calibration, duplicate repair or a completion can use public metadata.
      const ids = record.profile.modelIds ?? []

      if ((value.modelId ?? null) !== record.profile.modelId ||
        (value.modelIds?.length ?? 0) !== ids.length ||
        value.modelIds?.some((id, index) => id !== ids[index]) ||
        efforts.some((effort) =>
          value.autoModels?.[effort] !== record.profile.autoModels?.[effort] ||
          value.autoWorkerModels?.[effort] !== record.profile.autoWorkerModels?.[effort],
        )
      ) return yield* Effect.fail<ProviderFailure>("invalid-input")

      return {
        key: value.key === null ? undefined : Redacted.make(value.key),
        modelId: value.modelId,
        modelIds: value.modelIds ?? [],
        autoModels: value.autoModels,
        autoWorkerModels: value.autoWorkerModels,
        assignmentMode: value.assignmentMode,
        policyVersion: value.policyVersion,
        revision: value.revision,
      }
    })

    /** Reads one catalog using the connection that owns the requested revision. */
    const loadCatalog = Effect.fnUntraced(function* (revision: string) {
      const current = yield* configured(revision)
      const { key } = yield* credential(current)
      const models = yield* catalogModels(deps.fetch, current.profile.baseUrl + "/models", key)
      yield* configured(revision)

      return models
    })

    // A failed SQLite write must not make an older price or a missing model look current.
    let unsavedCatalog: { revision: string; at: number } | undefined

    /** Saves explicitly loaded metadata after Apply without making cache failures block setup. */
    const rememberCatalog = Effect.fnUntraced(function* (revision: string, models: readonly ProviderModel[]) {
      const store = deps.catalogStore

      if (!store) return null
      const current = yield* store.read(revision).pipe(Effect.orElseSucceed(() => null))
      const now = yield* Clock.currentTimeMillis
      const next = catalogSuccess(revision, models, now, current)

      unsavedCatalog = { revision, at: now }
      const cached = yield* store.replace(next ?? catalogFailure(revision, "catalog-unavailable", now, current)).pipe(
        Effect.andThen(store.read(revision)),
        Effect.orElseSucceed(() => null),
      )
      if (!cached || cached.attemptedAt !== now || !next || cached.lastFailure !== null) return null
      unsavedCatalog = undefined
      return cached.successfulSequence
    })

    const snapshot = Effect.fnUntraced(function* (revision: string) {
      yield* configured(revision)

      const saved = deps.catalogStore ? yield* deps.catalogStore.read(revision) : null
      if (unsavedCatalog?.revision === revision && saved && !saved.lastFailure && saved.attemptedAt <= unsavedCatalog.at)
        return null
      return saved
    })

    const refreshCatalogIfDue = Effect.gen(function* () {
      if (!deps.catalogStore) return
      const current = yield* deps.read()

      if (!current || (!current.profile.hasKey && !isLocalProviderUrl(current.profile.baseUrl))) return
      const revision = current.profile.revision
      yield* refreshCatalogSnapshot(revision, loadCatalog, deps.catalogStore)
    })

    /** Excludes catalog entries explicitly incompatible with a text and tool workflow. */
    const eligibleForCalibration = (model: ProviderModel) =>
      !model.offline && !model.conflicting && validModelId(model.id) &&
      (model.type === undefined || model.type === "chat") &&
      (!model.inputModalities || model.inputModalities.includes("text")) &&
      (!model.outputModalities || model.outputModalities.includes("text")) &&
      model.capabilities?.tools !== "rejected" && model.capabilities?.tools !== "ignored"

    /** Rebuilds the verified selection without probing or assigning an unverified model. */
    const retainedCalibration = (profile: ProviderProfile, available?: ReadonlySet<string>) => {
      const retained: VerifiedEffortCandidate[] = []

      for (const effort of efforts) {
        const id = profile.autoModels?.[effort]

        if (id && (!available || available.has(id))) retained.push({ id, deepest: effort })
      }

      return selectVerifiedEfforts(retained)
    }

    /** Persists a server-selected profile using the current connection and saved credential. */
    const saveAutomatic = (profile: ProviderProfile, resolved: ReturnType<typeof resolveDesktopAutoProfile>) => save({
      kind: profile.kind,
      name: profile.name,
      baseUrl: profile.baseUrl,
      modelId: null,
      assignmentMode: "automatic",
      key: null,
      expectedRevision: profile.revision,
    }, resolved)

    /** Applies endpoint revocations and repairs older Auto profiles before exposing routes. */
    const readProfile = Effect.gen(function* () {
      const profile = (yield* deps.read())?.profile ?? null

      if (profile?.assignmentMode !== "automatic") return profile
      const revoked = revocation(profile.baseUrl)

      if (revoked && (profile.policyVersion !== revoked.policyVersion || profile.modelIds?.length))
        return yield* saveAutomatic(profile, revoked)
      const assigned = Object.values(profile.autoModels ?? {})
      const policyVersion = profile.policyVersion

      if ((policyVersion !== calibrationVersion && policyVersion !== legacyCalibrationVersion) ||
        new Set(assigned).size === assigned.length) return profile

      return yield* saveAutomatic(profile, { ...retainedCalibration(profile), policyVersion })
    })

    /** Tries a bounded number of catalog candidates against the saved endpoint. */
    const calibrateAuto = Effect.fnUntraced(function* (revision: string, models: readonly ProviderModel[], resume: boolean) {
      const current = yield* configured(revision)
      const { key } = yield* credential(current)
      const eligible = models.filter(eligibleForCalibration)
      const currencies = new Set(eligible.flatMap((model) => model.textPrice ? [model.textPrice.currency] : []))

      const ranked = eligible.map((model) => ({
        id: model.id,
        declaredTools: model.capabilities?.tools === "supported",
        estimatedPrice: model.textPrice && currencies.size <= 1
          ? model.textPrice.inputPerMillion * 3 + model.textPrice.outputPerMillion
          : undefined,
      })).sort((a, b) => Number(b.declaredTools) - Number(a.declaredTools) ||
        (a.estimatedPrice ?? Number.MAX_VALUE) - (b.estimatedPrice ?? Number.MAX_VALUE) ||
        a.id.localeCompare(b.id))

      const previous = calibrationCursor?.revision === revision ? calibrationCursor : undefined
      const rankedById = new Map(ranked.map((candidate) => [candidate.id, candidate]))
      const verified = new Map<string, VerifiedEffortCandidate>()

      for (const candidate of previous?.verified ?? []) {
        const fresh = rankedById.get(candidate.id)

        if (fresh) verified.set(candidate.id, { ...candidate, estimatedPrice: fresh.estimatedPrice })
      }

      if (!previous && current.profile.policyVersion === calibrationVersion) {
        for (const deepest of efforts) {
          const id = current.profile.autoModels?.[deepest]
          const recorded = id && rankedById.get(id)

          if (recorded) verified.set(recorded.id, { id: recorded.id, deepest, estimatedPrice: recorded.estimatedPrice })
        }
      }

      const attempted = new Set([...(previous?.attempted ?? [])].filter((id) => rankedById.has(id)))
      const unverified = ranked.filter((candidate) => !verified.has(candidate.id))
      const remaining = unverified.filter((candidate) => !attempted.has(candidate.id))

      if (!remaining.length && !resume) attempted.clear()
      const candidates = remaining.length || resume ? remaining : unverified

      for (const candidate of candidates.slice(0, 2)) {
        yield* configured(revision)
        const { deepest } = yield* calibrateCatalogModel(deps.fetch, current.profile.baseUrl, key, candidate.id)

        if (deepest) verified.set(candidate.id, { id: candidate.id, deepest, estimatedPrice: candidate.estimatedPrice })
        attempted.add(candidate.id)
        calibrationCursor = { revision, attempted: new Set(attempted), verified: [...verified.values()] }
      }

      const confirmed = [...verified.values()]

      return {
        more: candidates.length > 2,
        selection: confirmed.length ? { ...selectVerifiedEfforts(confirmed), policyVersion: calibrationVersion } : undefined,
      }
    })

    return Service.of({
      ...(deps.media && { mediaOrigin: deps.media.origin }),
      media: (revision, input, signal, confirm, queued) => Effect.gen(function* () {
        const adapter = deps.media

        if (!adapter) return yield* Effect.fail<MediaFailure>("not-configured")
        const current = yield* configured(revision).pipe(Effect.mapError((): MediaFailure => "stale-profile"))

        if (current.profile.baseUrl !== adapter.origin) return yield* Effect.fail<MediaFailure>("not-configured")
        const auth = yield* credential(current).pipe(Effect.mapError((): MediaFailure => "stale-profile"))

        if (!auth.key || auth.revision !== revision) return yield* Effect.fail<MediaFailure>("stale-profile")

        return yield* adapter.run(input, auth.key, deps.fetch, signal, confirm, revision, queued)
      }),
      verify: (revision) => configured(revision).pipe(Effect.flatMap(credential), Effect.asVoid),
      read: () => writes.withPermit(readProfile),
      save: (input) => writes.withPermit(save(input)),
      catalog: (revision) => catalogReads.withPermit(Effect.gen(function* () {
        const models = yield* loadCatalog(revision)
        const catalogSequence = yield* rememberCatalog(revision, models)

        return { models, catalogSequence }
      })),
      snapshot,
      refreshCatalogIfDue: catalogReads.withPermit(refreshCatalogIfDue),
      configureAuto: (revision, calibrate = false) => catalogReads.withPermit(Effect.gen(function* () {
        const current = yield* configured(revision)

        if (current.profile.assignmentMode !== "automatic") return yield* Effect.fail<ProviderFailure>("invalid-input")
        const next = calibrate === "continue" && continuation?.revision === revision ? continuation : undefined
        continuation = undefined
        const revoked = revocation(current.profile.baseUrl)

        if (revoked) {
          // Revoke before any network call. The old revision also stays invalid if the catalog is unavailable.
          const profile = yield* writes.withPermit(saveAutomatic(current.profile, revoked))
          calibrationCursor = undefined

          // There are no permitted Auto candidates. Manual catalog reads remain available separately.
          return { profile, models: [], catalogSequence: null }
        }

        const policy = deps.autoPolicy?.(current.profile.baseUrl)

        if (calibrate === "continue" && !next) return yield* Effect.fail<ProviderFailure>("calibration-no-match")

        if (next?.exhausted) {
          yield* credential(current)

          return next.exhausted
        }

        const models = next?.models ?? (yield* loadCatalog(revision))
        let resolved: ReturnType<typeof resolveDesktopAutoProfile> | undefined
        let more = false

        if (calibrate) {
          const batch = yield* calibrateAuto(revision, models, !!next).pipe(
            Effect.timeoutOrElse({
              duration: "100 seconds",
              orElse: () => Effect.fail<ProviderFailure>("timeout"),
            }),
          )

          more = batch.more
          resolved = batch.selection

          if (!resolved) {
            yield* configured(revision)

            if (calibrate === true && more) continuation = { revision, models }
            else yield* rememberCatalog(revision, models)

            return yield* Effect.fail<ProviderFailure>("calibration-no-match")
          }
        } else if (current.profile.policyVersion === calibrationVersion || current.profile.policyVersion === legacyCalibrationVersion) {
          const available = new Set(models.filter(eligibleForCalibration).map((model) => model.id))
          const selection = retainedCalibration(current.profile, available)

          if (efforts.some((effort) => selection.autoModels[effort] !== current.profile.autoModels?.[effort] ||
            selection.autoWorkerModels[effort] !== current.profile.autoWorkerModels?.[effort]))
            resolved = { ...selection, policyVersion: current.profile.policyVersion }
        } else if (policy) {
          resolved = resolveDesktopAutoProfile(policy, models)
        }

        if (!resolved) {
          const catalogSequence = yield* rememberCatalog(revision, models)

          return { profile: current.profile, models, catalogSequence }
        }

        const profile = yield* writes.withPermit(saveAutomatic(current.profile, resolved))

        if (calibrate && calibrationCursor?.revision === revision) {
          calibrationCursor = { ...calibrationCursor, revision: profile.revision }
        }

        const catalogSequence = yield* rememberCatalog(profile.revision, models)
        const result = { profile, models, catalogSequence }

        if (calibrate === true && efforts.some((effort) => !profile.autoModels?.[effort])) {
          continuation = { revision: profile.revision, models }

          if (!more) continuation.exhausted = result
        }

        return result
      })),
      probe: Effect.fnUntraced(function* (revision: string, modelId: string) {
        const id = modelId.trim()

        if (!validModelId(id)) return yield* Effect.fail<ProviderFailure>("invalid-input")
        const current = yield* configured(revision)
        const { key } = yield* credential(current)

        return yield* probeModel(deps.fetch, current.profile.baseUrl, key, id)
      }),
      complete: Effect.fnUntraced(function* (
        revision: string,
        modelId: string,
        body: string,
        requestSignal: AbortSignal,
        _context?: BudgetContext,
        admit?: () => void,
      ) {
        const current = yield* configured(revision)
        const revoked = current.profile.assignmentMode === "automatic" && revocation(current.profile.baseUrl)

        if (revoked) {
          yield* writes.withPermit(saveAutomatic(current.profile, revoked))

          return yield* Effect.fail<ProviderFailure>("stale-profile")
        }

        const additional = current.profile.modelIds ?? []

        if (!validModelId(modelId) || (current.profile.modelId !== modelId && !additional.includes(modelId)))
          return yield* Effect.fail<ProviderFailure>("invalid-input")
        const auth = yield* credential(current)

        if (auth.revision !== revision) return yield* Effect.fail<ProviderFailure>("invalid-input")

        return yield* Effect.tryPromise({
          try: async (signal) => {
            const key = auth.key && Redacted.value(auth.key)
            // No await between the balance decision and dispatch, including on asynchronous vaults.
            const outgoing = AbortSignal.any([signal, requestSignal])
            outgoing.throwIfAborted()
            admit?.()
            const response = await deps.fetch(current.profile.baseUrl + "/chat/completions", {
              method: "POST",
              redirect: "error",
              signal: outgoing,
              headers: completionHeaders(key),
              body,
            })

            return protectCompletionResponse(response, key)
          },
          catch: (error): CompletionFailure => error instanceof BudgetBlock ? error.code : "request-failed",
        })
      }),
    })
  })

/** Provides one isolated connection to consumers without multi-provider settings. */
export const layer = Layer.effect(Service, make)

/** Allows API model identifiers without control characters or header-sensitive whitespace. */
function validModelId(value: string) {
  return /^[!-~]{1,256}$/.test(value) && efpDesktopAutoEffort(value) === undefined
}
