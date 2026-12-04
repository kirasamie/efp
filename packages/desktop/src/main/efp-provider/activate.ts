import type { ProviderFailure, ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { Effect } from "effect"

/** Reconnects to the saved revision, retrying once if a different reconnect was already in flight. */
export const activateProvider = Effect.fnUntraced(function* (
  revision: string,
  read: Effect.Effect<ProviderProfile | null, ProviderFailure>,
  reconnect: Effect.Effect<{ readonly managedRevision?: string }, unknown>,
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const profile = yield* read
    if (profile?.revision !== revision) return yield* Effect.fail<ProviderFailure>("stale-profile")
    const expected = profile.modelId || profile.modelIds?.length ? revision : undefined
    const active = yield* reconnect.pipe(Effect.mapError((): ProviderFailure => "request-failed"))
    if ((yield* read)?.revision !== revision) return yield* Effect.fail<ProviderFailure>("stale-profile")
    if (active.managedRevision === expected) return
  }
  return yield* Effect.fail<ProviderFailure>("stale-profile")
})
