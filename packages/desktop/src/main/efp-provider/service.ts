export * as DesktopProvider from "./service"

import { randomUUID } from "node:crypto"
import {
  ProviderKind,
  type ProviderFailure,
  type ProviderModel,
  type ProviderProfile,
  type ProviderSave,
} from "@opencode/schema/efp-desktop-provider"
import { Context, Effect, Layer, Redacted, Schema, Semaphore } from "effect"

import { catalogModels, probeModel } from "./transport"

const polzaBaseUrl = "https://polza.ai/api/v1"
const StoredCredential = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, kind: ProviderKind, baseUrl: Schema.String }),
)
const decodeCredential = Schema.decodeUnknownEffect(StoredCredential)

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
  }
>()("EFP/DesktopProvider") {}

/** Accepts only an explicit HTTPS endpoint and canonicalizes its trailing slash. */
function normalizeBaseUrl(kind: ProviderProfile["kind"], input: string) {
  if (input.length > 2048 || !/^https:\/\//i.test(input.trim()) || /[?#\\]/.test(input)) return
  const url = URL.parse(input.trim())
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return
  const baseUrl = url.href.replace(/\/+$/, "")
  if (baseUrl.length > 2048) return
  return kind === "polza" && baseUrl !== polzaBaseUrl ? undefined : baseUrl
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
      if (!baseUrl || !name || name.length > 120 || (modelId !== null && !validModelId(modelId)))
        return yield* Effect.fail<ProviderFailure>("invalid-input")

      const key = input.key?.trim()
      if (input.key !== null && (!key || !/^[!-~]{1,2048}$/.test(key)))
        return yield* Effect.fail<ProviderFailure>("invalid-input")
      const previous = yield* deps.read()
      if ((previous?.profile.revision ?? null) !== input.expectedRevision)
        return yield* Effect.fail<ProviderFailure>("stale-profile")
      if (key === undefined && (previous?.profile.kind !== input.kind || previous.profile.baseUrl !== baseUrl))
        return yield* Effect.fail<ProviderFailure>("key-required")
      const encrypted =
        key === undefined
          ? previous?.encrypted
          : yield* deps.encrypt(Redacted.make(JSON.stringify({ key, kind: input.kind, baseUrl })))
      if (encrypted === undefined) return yield* Effect.fail<ProviderFailure>("key-required")

      const profile = { kind: input.kind, name, baseUrl, modelId, hasKey: true, revision: randomUUID() }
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
      return Redacted.make(value.key)
    })

    return Service.of({
      read: () => deps.read().pipe(Effect.map((record) => record?.profile ?? null)),
      save: (input) => writes.withPermit(save(input)),
      catalog: Effect.fnUntraced(function* (revision: string) {
        const current = yield* configured(revision)
        const key = current.profile.kind === "polza" ? undefined : yield* credential(current)
        const path = current.profile.kind === "polza" ? "/models?type=chat" : "/models"
        return yield* catalogModels(deps.fetch, current.profile.baseUrl + path, key)
      }),
      probe: Effect.fnUntraced(function* (revision: string, modelId: string) {
        const id = modelId.trim()
        if (!validModelId(id)) return yield* Effect.fail<ProviderFailure>("invalid-input")
        const current = yield* configured(revision)
        const key = yield* credential(current)
        return yield* probeModel(deps.fetch, current.profile.baseUrl, key, id)
      }),
    })
  }),
)

/** Allows API model identifiers without control characters or header-sensitive whitespace. */
function validModelId(value: string) {
  return /^[!-~]{1,256}$/.test(value)
}
