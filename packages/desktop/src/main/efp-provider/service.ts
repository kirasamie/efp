export * as DesktopProvider from "./service"

import { randomUUID } from "node:crypto"
import {
  ProviderAdditionalModels,
  ProviderKind,
  ProviderPresets,
  type ProviderFailure,
  type ProviderModel,
  type ProviderProfile,
  type ProviderSave,
} from "@opencode/schema/efp-desktop-provider"
import { EfpDesktopAutoModels, efpDesktopAutoEffort, efpDesktopEfforts } from "@opencode/schema/efp-desktop-runtime"
import { Context, Effect, Layer, Option, Redacted, Schema, Semaphore } from "effect"

import { catalogModels, probeModel } from "./transport"
import { protectCompletionResponse } from "./broker-response"

const StoredCredential = Schema.fromJsonString(
  Schema.Struct({
    key: Schema.String,
    kind: ProviderKind,
    baseUrl: Schema.String,
    modelId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    modelIds: Schema.optionalKey(ProviderAdditionalModels),
    autoModels: Schema.optionalKey(EfpDesktopAutoModels),
    autoWorkerModels: Schema.optionalKey(EfpDesktopAutoModels),
    revision: Schema.optionalKey(Schema.String),
  }),
)
const decodeKind = Schema.decodeUnknownOption(ProviderKind)
const decodeCredential = Schema.decodeUnknownEffect(StoredCredential)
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
  }
>()("EFP/DesktopProviderDependencies") {}

/** Manages one provider profile and runs only explicitly requested network operations. */
export class Service extends Context.Service<
  Service,
  {
    /** Reads the saved profile without decrypting its key. */
    readonly read: () => Effect.Effect<ProviderProfile | null, ProviderFailure>
    /** Replaces a profile and checks that a retained key stays at its saved destination. */
    readonly save: (input: ProviderSave) => Effect.Effect<ProviderProfile, ProviderFailure>
    /** Loads selectable model IDs from the saved API. */
    readonly catalog: (revision: string) => Effect.Effect<readonly ProviderModel[], ProviderFailure>
    /** Runs one fixed, bounded completion against the saved API. */
    readonly probe: (revision: string, modelId: string) => Effect.Effect<void, ProviderFailure>
    /** Runs an admitted chat request using a model bound to the saved endpoint. */
    readonly complete: (
      revision: string,
      modelId: string,
      body: string,
      signal: AbortSignal,
    ) => Effect.Effect<Response, ProviderFailure>
  }
>()("EFP/DesktopProvider") {}

/** Accepts only an explicit HTTPS endpoint and canonicalizes its trailing slash. */
function normalizeBaseUrl(kind: ProviderProfile["kind"], input: string) {
  const knownKind = Option.getOrUndefined(decodeKind(kind))
  if (!knownKind) return
  if (input.length > 2048 || !/^https:\/\//i.test(input.trim()) || /[?#\\]/.test(input)) return
  const url = URL.parse(input.trim())
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return
  const baseUrl = url.href.replace(/\/+$/, "")
  if (baseUrl.length > 2048) return
  const presetUrl = ProviderPresets[knownKind].baseUrl
  return presetUrl !== null && baseUrl !== presetUrl ? undefined : baseUrl
}

/** Composes persistence and bounded transport behind the Desktop provider contract. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const deps = yield* Dependencies
    const writes = yield* Semaphore.make(1)

    const save = Effect.fnUntraced(function* (input: ProviderSave) {
      const baseUrl = normalizeBaseUrl(input.kind, input.baseUrl)
      const name = input.name.trim()
      const modelId = input.modelId?.trim() || null
      const additional = input.modelIds?.map((id) => id.trim()) ?? []
      if (additional.length > 15 || additional.some((id) => !validModelId(id)))
        return yield* Effect.fail<ProviderFailure>("invalid-input")
      const modelIds = Array.from(new Set(additional.filter((id) => id !== modelId)))
      if (!baseUrl || !name || name.length > 120 || (modelId !== null && !validModelId(modelId)))
        return yield* Effect.fail<ProviderFailure>("invalid-input")
      const assignments = decodeAutoModels(input.autoModels ?? {})
      const workers = decodeAutoModels(input.autoWorkerModels ?? {})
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

      const key = input.key?.trim()
      if (input.key !== null && (!key || !/^[!-~]{1,2048}$/.test(key)))
        return yield* Effect.fail<ProviderFailure>("invalid-input")
      const previous = yield* deps.read()
      if ((previous?.profile.revision ?? null) !== input.expectedRevision)
        return yield* Effect.fail<ProviderFailure>("stale-profile")
      if (key === undefined && (previous?.profile.kind !== input.kind || previous.profile.baseUrl !== baseUrl))
        return yield* Effect.fail<ProviderFailure>("key-required")
      const nextKey = key ?? (previous ? Redacted.value((yield* credential(previous)).key) : undefined)
      if (nextKey === undefined) return yield* Effect.fail<ProviderFailure>("key-required")
      const revision = randomUUID()
      const envelope = JSON.stringify({
        key: nextKey,
        kind: input.kind,
        baseUrl,
        modelId,
        modelIds,
        autoModels,
        autoWorkerModels,
        revision,
      })
      if (envelope.length > 8_192) return yield* Effect.fail<ProviderFailure>("invalid-input")
      const encrypted = yield* deps.encrypt(Redacted.make(envelope))

      const profile = {
        kind: input.kind,
        name,
        baseUrl,
        modelId,
        ...(modelIds.length ? { modelIds } : {}),
        ...(efforts.some((effort) => autoModels[effort] !== undefined) ? { autoModels } : {}),
        ...(efforts.some((effort) => autoWorkerModels[effort] !== undefined) ? { autoWorkerModels } : {}),
        hasKey: true,
        revision,
      }
      yield* deps.write({ profile, encrypted })
      return profile
    })

    const configured = Effect.fnUntraced(function* (revision: string) {
      const record = yield* deps.read()
      if (!record) return yield* Effect.fail<ProviderFailure>("not-configured")
      if (record.profile.revision !== revision) return yield* Effect.fail<ProviderFailure>("stale-profile")
      if (normalizeBaseUrl(record.profile.kind, record.profile.baseUrl) !== record.profile.baseUrl)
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
        !/^[!-~]{1,2048}$/.test(value.key)
      )
        return yield* Effect.fail<ProviderFailure>("storage-unavailable")
      return {
        key: Redacted.make(value.key),
        modelId: value.modelId,
        modelIds: value.modelIds ?? [],
        autoModels: value.autoModels,
        autoWorkerModels: value.autoWorkerModels,
        revision: value.revision,
      }
    })

    return Service.of({
      read: () => deps.read().pipe(Effect.map((record) => record?.profile ?? null)),
      save: (input) => writes.withPermit(save(input)),
      catalog: Effect.fnUntraced(function* (revision: string) {
        const current = yield* configured(revision)
        const catalog = ProviderPresets[current.profile.kind].catalog
        const key = catalog.authorization === "bearer" ? (yield* credential(current)).key : undefined
        const models = yield* catalogModels(deps.fetch, current.profile.baseUrl + catalog.path, key)
        yield* configured(revision)
        return models
      }),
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
      ) {
        const current = yield* configured(revision)
        const additional = current.profile.modelIds ?? []
        if (!validModelId(modelId) || (current.profile.modelId !== modelId && !additional.includes(modelId)))
          return yield* Effect.fail<ProviderFailure>("invalid-input")
        const auth = yield* credential(current)
        if (
          auth.modelId !== current.profile.modelId ||
          auth.revision !== revision ||
          auth.modelIds.length !== additional.length ||
          auth.modelIds.some((id, index) => id !== additional[index]) ||
          efforts.some(
            (effort) =>
              auth.autoModels?.[effort] !== current.profile.autoModels?.[effort] ||
              auth.autoWorkerModels?.[effort] !== current.profile.autoWorkerModels?.[effort],
          )
        )
          return yield* Effect.fail<ProviderFailure>("invalid-input")
        return yield* Effect.tryPromise({
          try: async (signal) => {
            const key = Redacted.value(auth.key)
            const response = await deps.fetch(current.profile.baseUrl + "/chat/completions", {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.any([signal, requestSignal]),
              headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
              body,
            })
            return protectCompletionResponse(response, key)
          },
          catch: (): ProviderFailure => "request-failed",
        })
      }),
    })
  }),
)

/** Allows API model identifiers without control characters or header-sensitive whitespace. */
function validModelId(value: string) {
  return /^[!-~]{1,256}$/.test(value) && efpDesktopAutoEffort(value) === undefined
}
