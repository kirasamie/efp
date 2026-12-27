import { and, desc, eq, or, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"
import type { ManagedModel } from "../managed-model.js"
import { EfpModelPin } from "@opencode/schema/session-message"

const decode = Schema.decodeUnknownOption(Schema.NullOr(EfpModelPin))

/** Reads the durable route for an active turn or the most recent pinned user message. */
export const readEfpModelPin = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  managedModels: ManagedModel.Policy,
  scope: "active" | "latest" = "active",
) {
  const pinnedUser = and(
    eq(SessionMessageTable.type, "user"),
    sql`json_type(${SessionMessageTable.data}, '$.efpModelPin') is not null`,
  )
  const marker = yield* db
    .select({ type: SessionMessageTable.type, data: SessionMessageTable.data })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        scope === "latest" ? pinnedUser : or(eq(SessionMessageTable.type, "idle"), pinnedUser),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)

  if (marker?.type !== "user") return undefined
  const pin = decode("efpModelPin" in marker.data ? marker.data.efpModelPin : undefined)
  if (
    Option.isNone(pin) ||
    (pin.value !== null &&
      managedModels.forProvider(pin.value.ref.providerID)?.revisionRequired !== true &&
      (pin.value.revision !== null ||
        pin.value.autoEffort !== undefined ||
        pin.value.workerModelId !== undefined ||
        pin.value.autoWorker))
  )
    return yield* Effect.die(new Error("Invalid stored EFP model pin"))
  return pin.value ?? undefined
})

/** Compares the identity and profile revision without considering object identity. */
export function sameEfpModelPin(first?: EfpModelPin, second?: EfpModelPin) {
  return (
    first?.autoEffort === second?.autoEffort &&
    first?.revision === second?.revision &&
    first?.workerModelId === second?.workerModelId &&
    first?.autoWorker === second?.autoWorker &&
    first?.manualWorker === second?.manualWorker &&
    first?.ref.providerID === second?.ref.providerID &&
    first?.ref.id === second?.ref.id &&
    first?.ref.variant === second?.ref.variant
  )
}
