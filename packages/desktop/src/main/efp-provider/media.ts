import path from "node:path"
import { EfpDesktopEffort } from "@opencode/schema/efp-desktop-runtime"
import { brokerFrame } from "@opencode/util/efp-media-format"
import { type Effect, Option, type Redacted, Schema } from "effect"
import type { VideoRecovery, VideoSettlement } from "./video-recovery"

const scope = {
  job: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  project: Schema.String.check(Schema.isBetweenLength(1, 4096)),
  session: Schema.String.check(Schema.isPattern(/^ses_[a-zA-Z0-9_-]{1,128}$/)),
}
/** Private sidecar message. No destination, model ID, credentials or arbitrary provider options. */
const Input = Schema.Struct({
  ...scope,
  operation: Schema.Literals(["edit", "generate", "video"]),
  effort: EfpDesktopEffort,
  instruction: Schema.String.check(Schema.isMaxLength(1500)),
  path: Schema.String.check(Schema.isMaxLength(512)),
  image: Schema.String.check(Schema.isMaxLength(13_333_336)),
  resume: Schema.optionalKey(Schema.Literal(true)),
})

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Input), { onExcessProperty: "error" })
const Received = Schema.Struct({ ...scope, received: scope.job })
const decodeReceived = Schema.decodeUnknownOption(Schema.fromJsonString(Received), { onExcessProperty: "error" })

export type MediaInput = typeof Input.Type
export type VideoReceipt = typeof Received.Type

export type MediaFailure = "cancelled" | "not-configured" | "stale-profile" | "already-requested" | "budget-blocked" |
  "video-pending" | "video-missing" |
  "invalid-input" | "unavailable" | "unconfirmed" | "busy" | "rate-limited" | "rejected"

export type MediaResult = {
  readonly bytes: Buffer
  readonly type: "image/png" | "image/jpeg" | "image/webp" | "video/mp4"
  readonly model: string
  readonly usd: number
}

/** Adapters only operate on an exact saved connection inside the main process. */
export interface MediaAdapter {
  readonly origin: string
  readonly run: (
    input: MediaInput,
    key: Redacted.Redacted<string>,
    fetch: MediaFetch,
    signal: AbortSignal,
    confirm?: MediaHost["confirm"],
    revision?: string,
    queued?: VideoSettlement,
  ) => Effect.Effect<MediaResult, MediaFailure>
}

export type MediaFetch = (url: string, init: RequestInit) => Promise<Response>

export type MediaOperation = (
  revision: string,
  input: MediaInput,
  signal: AbortSignal,
  confirm?: MediaHost["confirm"],
  queued?: VideoSettlement,
) => Effect.Effect<MediaResult, MediaFailure>

/** No caller-provided absolute paths or invisible overrides in the consent dialog. */
function projectImage(path: string) {
  return /\.(png|jpe?g)$/i.test(path) && path.split("/").every(part =>
    !!part && !/^[. ]|[ .]$|[<>:"\\|?*\t\r\n]|^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(part))
}

/** A visual prompt never needs embedded credentials, URIs or a local directory. */
function sensitive(text: string) {
  return /[a-z]:[\\/]|\\\\|(?:^|\s)\/(?:[^/\s]+\/)+|https?:\/\/|data:image\/|(?:bearer\s+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*)\S+|\b(?:sk-|vapi_|ghp_|github_pat_)[a-z0-9_-]{10,}|-----BEGIN .*PRIVATE KEY/i.test(text)
}

function projectAllowed(project: string) {
  return path.isAbsolute(project) && path.resolve(project) === project && project !== path.parse(project).root &&
    !/^(?:\\\\|\/\/)|[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/.test(project)
}

/** Separate local acknowledgement after Core verifies the saved file. It cannot issue a request. */
export function decodeVideoReceipt(value: string) {
  if (value.length > 32_768) return
  const receipt = Option.getOrUndefined(decodeReceived(value))
  if (receipt && projectAllowed(receipt.project)) return receipt
}

/** Reject oversized, mismatched and non-canonical attachments before looking up credentials. */
export function decodeMediaRequest(value: string) {
  const input = Option.getOrUndefined(decode(value))

  if (!input || !projectAllowed(input.project)) return
  if (input.resume)
    return input.operation === "video" && !input.instruction && !input.path && !input.image ? input : undefined
  if (!input.instruction || input.instruction.trim() !== input.instruction || sensitive(input.instruction) ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/.test(input.instruction + input.path + input.project))
    return

  if (!input.path && !input.image) return input.operation === "edit" ? undefined : input

  if (input.operation === "generate" || !input.image || !projectImage(input.path)) return
  const bytes = Buffer.from(input.image, "base64")

  if (bytes.length > 10_000_000 || bytes.toString("base64") !== input.image) return
  return brokerFrame(bytes) ? input : undefined
}

/** Consent is local. The adapter sends only the displayed instruction and optional frame. */
export type MediaProposal = {
  readonly model: string
  readonly usd: number
  readonly settings: string
  readonly input: MediaInput
}

export interface MediaHost {
  readonly video?: VideoRecovery
  /** Native approval defaults to cancel. No project or provider code can grant it. */
  readonly confirm: (proposal: MediaProposal, signal: AbortSignal, beforeReserve?: () => void) => Promise<boolean>
  /** Reserve a unique job before review to prevent replays across restarts. */
  readonly reserve: (job: string, model: string, usd: number) => boolean
  /** Keep only the outcome, never the prompt, file path, media bytes or provider response. */
  readonly mark: (job: string, state: "running" | "succeeded" | MediaFailure) => void
}
