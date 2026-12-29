import type { Readable } from "node:stream"
import {
  EfpDesktopAdditionalModels,
  EfpDesktopAutoModels,
  EfpDesktopModelId,
  efpDesktopAutoEffort,
  efpDesktopEfforts,
} from "@opencode/schema/efp-desktop-runtime"
import { Effect, Option, Redacted, Schema } from "effect"

// 64 IDs plus 9 Auto references can each expand to 512 bytes, leaving over 3 KiB for JSON and lease fields.
const maxBootstrapBytes = 40 * 1024

const BootstrapLine = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/)),
    token: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)),
    revision: Schema.String.check(
      Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    ),
    modelId: EfpDesktopModelId,
    modelIds: Schema.optionalKey(EfpDesktopAdditionalModels),
    autoModels: Schema.optionalKey(EfpDesktopAutoModels),
    autoWorkerModels: Schema.optionalKey(EfpDesktopAutoModels),
    autoReviewModels: Schema.optionalKey(EfpDesktopAutoModels),
    chatOnly: Schema.optionalKey(Schema.Literal(true)),
  }),
)
const decodeLine = Schema.decodeUnknownOption(BootstrapLine, { onExcessProperty: "error" })

/** A process-local capability for the supervised EFP Desktop broker. */
export interface EfpBrokerBootstrap {
  readonly url: string
  readonly token: Redacted.Redacted<string>
  readonly revision: string
  readonly modelId: string
  readonly modelIds?: ReadonlyArray<string>
  readonly autoModels?: EfpDesktopAutoModels
  readonly autoWorkerModels?: EfpDesktopAutoModels
  readonly autoReviewModels?: EfpDesktopAutoModels
  readonly chatOnly?: true
}

/** Reports only the failure category, so input and credentials cannot leak through diagnostics. */
export class EfpBrokerBootstrapError extends Schema.TaggedError<EfpBrokerBootstrapError>()("EfpBrokerBootstrapError", {
  reason: Schema.Literals(["invalid", "unavailable", "timeout"]),
}) {}

/** Reads one bounded inherited frame and releases the reader while leaving the ownership pipe open. */
export function readEfpBrokerBootstrap(input: Readable) {
  return Effect.callback<EfpBrokerBootstrap, EfpBrokerBootstrapError>((resume) => {
    const buffer = Buffer.alloc(maxBootstrapBytes)
    let offset = 0

    /** Removes listeners on settlement or interruption without consuming lease EOF. */
    const cleanup = () => {
      input.pause()
      input.off("data", data)
      input.off("error", unavailable)
      input.off("end", unavailable)
      input.off("close", unavailable)
      buffer.fill(0)
    }
    const fail = (reason: EfpBrokerBootstrapError["reason"]) => {
      cleanup()
      resume(Effect.fail(new EfpBrokerBootstrapError({ reason })))
    }
    const unavailable = () => fail("unavailable")
    const data = (chunk: unknown) => {
      if (!Buffer.isBuffer(chunk)) return fail("invalid")

      const newline = chunk.indexOf(0x0a)
      const length = newline === -1 ? chunk.length : newline
      if (offset + length > buffer.length) return fail("invalid")
      chunk.copy(buffer, offset, 0, length)
      offset += length
      if (newline === -1) return
      if (length + 1 !== chunk.length) return fail("invalid")

      const decoded = Option.getOrUndefined(decodeLine(buffer.toString("utf8", 0, offset)))
      if (!decoded || !URL.canParse(decoded.url)) return fail("invalid")
      const modelIds = decoded.modelIds ?? []
      const approved = new Set([decoded.modelId, ...modelIds])
      if (approved.size !== modelIds.length + 1 || [...approved].some((id) => efpDesktopAutoEffort(id) !== undefined))
        return fail("invalid")
      if (Object.values(decoded.autoModels ?? {}).some((id) => !approved.has(id))) return fail("invalid")
      if (
        efpDesktopEfforts.some((effort) => {
          const roles = [decoded.autoWorkerModels?.[effort], decoded.autoReviewModels?.[effort]]
          return roles.some((id) => id !== undefined && (!approved.has(id) || decoded.autoModels?.[effort] === undefined))
        })
      )
        return fail("invalid")

      cleanup()
      resume(Effect.succeed({ ...decoded, token: Redacted.make(decoded.token) }))
    }

    if (input.destroyed || input.readableEnded) {
      unavailable()
      return
    }

    input.once("error", unavailable)
    input.once("end", unavailable)
    input.once("close", unavailable)
    input.on("data", data)
    return Effect.sync(cleanup)
  }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => Effect.fail(new EfpBrokerBootstrapError({ reason: "timeout" })),
    }),
  )
}
