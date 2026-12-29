import {
  ProviderCatalogSnapshotData,
  type ProviderCatalogSnapshot,
  type ProviderFailure,
  type ProviderModel,
} from "@opencode/schema/efp-desktop-provider"
import { Clock, Effect, Result, Schedule, Schema } from "effect"

const day = 24 * 60 * 60 * 1000
const initialRetry = 5 * 60 * 1000
const maximumRetry = 60 * 60 * 1000
const fitsSnapshot = Schema.is(ProviderCatalogSnapshotData.mapFields((fields) => ({ models: fields.models })))

/** Records a successful catalog and reports change counts only after an initial baseline. */
export function catalogSuccess(
  revision: string,
  models: readonly ProviderModel[],
  attemptedAt: number,
  previous: ProviderCatalogSnapshot | null,
): ProviderCatalogSnapshotData | undefined {
  if (!fitsSnapshot({ models })) return
  const before = new Set(previous?.models.map((model) => model.id))
  const after = new Set(models.map((model) => model.id))
  const hadCatalog = previous?.refreshedAt != null
  return {
    revision, models, refreshedAt: attemptedAt, attemptedAt, nextAttemptAt: attemptedAt + day,
    lastFailure: null,
    addedIds: hadCatalog ? [...after].filter((id) => !before.has(id)) : [],
    unavailableIds: hadCatalog ? [...before].filter((id) => !after.has(id)) : [],
  }
}

/** Keep the last list for display and explicitly invalidate it for new recommendations and approvals. */
export function catalogFailure(
  revision: string, lastFailure: ProviderFailure, attemptedAt: number, previous: ProviderCatalogSnapshot | null,
): ProviderCatalogSnapshotData {
  const retry = previous?.lastFailure
    ? Math.min(maximumRetry, 2 * (previous.nextAttemptAt - previous.attemptedAt))
    : initialRetry
  return {
    revision, lastFailure, attemptedAt, nextAttemptAt: attemptedAt + retry,
    models: previous?.models ?? [],
    refreshedAt: previous?.refreshedAt ?? null,
    addedIds: previous?.addedIds ?? [],
    unavailableIds: previous?.unavailableIds ?? [],
  }
}

/** Attempts a due catalog read and keeps the most recent successful result when the API fails. */
export const refreshCatalogSnapshot = Effect.fnUntraced(function* (
  revision: string,
  catalog: (revision: string) => Effect.Effect<readonly ProviderModel[], ProviderFailure>,
  store: {
    readonly read: (revision: string) => Effect.Effect<ProviderCatalogSnapshot | null, ProviderFailure>
    readonly replace: (snapshot: ProviderCatalogSnapshotData) => Effect.Effect<void, ProviderFailure>
  },
) {
  const previous = yield* store.read(revision)
  const now = yield* Clock.currentTimeMillis
  if (previous && now >= previous.attemptedAt && now < previous.nextAttemptAt) return

  const result = yield* Effect.result(catalog(revision).pipe(Effect.flatMap((models) =>
    fitsSnapshot({ models }) ? Effect.succeed(models) : Effect.fail("catalog-unavailable" as const),
  )))
  const attemptedAt = yield* Clock.currentTimeMillis
  if (Result.isFailure(result)) {
    if (result.failure === "stale-profile" || result.failure === "not-configured") return
    yield* store.replace(catalogFailure(revision, result.failure, attemptedAt, previous))
    return
  }

  const next = catalogSuccess(revision, result.success, attemptedAt, previous)
  if (next) yield* store.replace(next)
})

/** Checks immediately after startup, then once a minute until the desktop scope closes. */
export const runCatalogRefresh = (refresh: Effect.Effect<void, ProviderFailure>) =>
  refresh.pipe(Effect.catch(() => Effect.void), Effect.repeat(Schedule.spaced("1 minute")))
