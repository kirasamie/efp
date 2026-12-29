import type { EfpDesktopEffort, EfpDesktopMedia } from "@opencode/schema/efp-desktop-runtime"
import { imageFrame, validateVideo } from "@opencode/util/efp-media-format"
import { inspectImage } from "./efp-image-info.js"
import { digest, format, imageLimit, videoLimit } from "./efp-media-files.js"

const errors = new Set([
  "cancelled",
  "not-configured",
  "stale-profile",
  "already-requested",
  "budget-blocked",
  "invalid-input",
  "unavailable",
  "unconfirmed",
  "busy",
  "rate-limited",
  "rejected",
  "video-pending",
  "video-missing",
])

/** Scope bound by Core for the local consent dialog. Desktop must omit both fields upstream. */
interface Request {
  readonly project: string
  readonly session: string
  readonly operation: "edit" | "generate" | "video"
  readonly effort: EfpDesktopEffort
  readonly instruction: string
  readonly path: string
  readonly image: string
  readonly job: string
  readonly resume?: true
}

/** Acknowledge one verified local video without replaying any part of the generation request. */
export async function acknowledgeVideo(
  media: EfpDesktopMedia,
  { project, session, job }: Pick<Request, "project" | "session" | "job">,
  received: string,
) {
  const response = await media(JSON.stringify({ project, session, job, received }), AbortSignal.timeout(5_000))
  await response.body?.cancel().catch(() => undefined)
  return response.status === 204
}

/** Limit streamed data independently of content-length, including decoded transfer encodings. */
async function collect(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) return Buffer.concat(chunks, length)
      length += item.value.byteLength
      if (length > limit) throw new Error("oversized response")
      chunks.push(item.value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/** Accept only known broker failures or verified media. Never return response text to the coding model. */
export async function exchange(media: EfpDesktopMedia, request: Request, signal: AbortSignal) {
  if (request.resume && (request.operation !== "video" || request.effort !== "standard" ||
      request.path || request.image || request.instruction)) return { error: "invalid-input" }
  if (!request.resume && !request.instruction.trim()) return { error: "invalid-input" }
  const response = await media(JSON.stringify(request), signal)
  const headers = response.headers
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => undefined)
    const error = headers.get("x-efp-media-error")
    return { error: error && errors.has(error) ? error : "unconfirmed" }
  }
  const mime = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  const video = request.operation === "video"
  const limit = video ? videoLimit : imageLimit
  const sha = headers.get("x-efp-media-sha256")?.toLowerCase()
  const model = headers.get("x-efp-media-model")
  const price = headers.get("x-efp-media-usd")
  if (
    !model || !/^[a-zA-Z0-9._-]{1,128}$/.test(model) ||
    !price || !/^\d+(?:\.\d+)?$/.test(price) || !Number.isFinite(Number(price)) ||
    !sha || !/^[a-f0-9]{64}$/.test(sha) ||
    Number(headers.get("content-length")) > limit ||
    !mime || (video ? mime !== "video/mp4" : !["image/png", "image/jpeg", "image/webp"].includes(mime))
  ) {
    await response.body.cancel().catch(() => undefined)
    return { error: "unconfirmed" }
  }
  const bytes = await collect(response.body, limit)
  const ext = format(bytes)
  if (!ext || (video ? ext !== "mp4" : mime !== "image/" + (ext === "jpg" ? "jpeg" : ext)) || digest(bytes) !== sha)
    return { error: "unconfirmed" }
  const result = { bytes, sha, ext, model, estimatedUsd: Number(price) }
  if (video) return validateVideo(bytes) ? { ...result, image: undefined } : { error: "unconfirmed" }
  const frame = imageFrame(bytes, mime)
  // The image endpoint promises a still. An animation requires a separate integration path.
  if (!frame || frame.png?.animated) return { error: "unconfirmed" }
  return { ...result, image: (await inspectImage(frame, bytes)).image }
}
