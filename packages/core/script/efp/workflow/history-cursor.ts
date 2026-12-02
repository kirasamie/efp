import { createHash } from "node:crypto"
import { Effect, Result, Schema } from "effect"
import { Base64Url } from "effect/encoding"

/** Pagination position bound to the repository and normalized query that produced it. */
const HistoryAnchor = Schema.Struct({
  version: Schema.Literal(1),
  scope: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  sequence: Schema.Int.check(Schema.isGreaterThan(0)),
})

const HistoryAnchorJson = Schema.fromJsonString(HistoryAnchor)
const encodeAnchor = Schema.encodeSync(HistoryAnchorJson)
const decodeAnchor = Schema.decodeUnknownEffect(HistoryAnchorJson)

/** Hashes the filter so the opaque cursor does not include the user search text. */
export function cursorScope(repoId: string, search: string) {
  return createHash("sha256").update(repoId).update("\0").update(search).digest("hex")
}

/** Creates an opaque cursor after the last row displayed by the client. */
export function nextRunCursor(scope: string, sequence: number) {
  return Base64Url.encode(encodeAnchor({ version: 1, scope, sequence }))
}

/** Rejects malformed or mismatched cursors before they reach SQLite. */
export function readRunCursor(cursor: string, scope: string) {
  return Effect.gen(function* () {
    const decoded = Base64Url.decodeString(cursor)
    if (Result.isFailure(decoded)) return yield* Effect.fail("invalid-input" as const)

    const anchor = yield* decodeAnchor(decoded.success).pipe(Effect.mapError(() => "invalid-input" as const))
    if (anchor.scope !== scope) return yield* Effect.fail("invalid-input" as const)

    return anchor.sequence
  })
}
