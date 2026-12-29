import { setTimeout as wait } from "node:timers/promises"
import { efpVeniceMedia } from "@opencode/schema/efp-desktop-runtime"
import { validateImage, validateVideo } from "@opencode/util/efp-media-format"
import { Effect, Option, Redacted, Schema } from "effect"
import type { MediaAdapter, MediaFailure, MediaFetch, MediaHost, MediaInput, MediaResult } from "./media"
import { outboundFrame } from "./media-frame"
import { mediaPlan, mediaTarget, veniceOrigin } from "./media-venice-policy"
import type { VideoRecovery, VideoSettlement } from "./video-recovery"

const quote = Schema.decodeUnknownOption(Schema.Struct({ quote: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)) }))

const ticket = Schema.decodeUnknownOption(Schema.Struct({
  model: Schema.String,
  queue_id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._:-]{1,256}$/)),
  download_url: Schema.optionalKey(Schema.Unknown),
}))

const processing = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.Literal("PROCESSING") }))

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

type MediaFields = Readonly<Record<string, string | number | boolean | undefined>>

/** Normalize failures at this boundary. Do not retain response or exception text in a trace. */
class MediaError extends Error {
  constructor(readonly code: MediaFailure) {
    super(code)
  }
}

/** Enforce the limit on decoded bytes, including for chunked and compressed responses. */
async function read(response: Response, max: number) {
  if (!response.body || Number(response.headers.get("content-length")) > max) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error("invalid size")
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let count = 0

  try {
    while (true) {
      const part = await reader.read()

      if (part.done) return Buffer.concat(chunks, count)
      count += part.value.length

      if (count > max) {
        void reader.cancel().catch(() => undefined)
        throw new Error("invalid size")
      }

      chunks.push(part.value)
    }
  } finally {
    reader.releaseLock()
  }
}

function typeOf(response: Response) {
  return response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
}

/** Reject malformed provider replies before decoding a catalog, price or queue ticket. */
async function json(response: Response, max = 16_384) {
  if (typeOf(response) !== "application/json") {
    void response.body?.cancel().catch(() => undefined)
    throw new Error("invalid format")
  }

  const parsed = parseJson((await read(response, max)).toString("utf8"))

  if (Option.isNone(parsed)) throw new Error("invalid JSON")

  return parsed.value
}

/** Only fixed API endpoints are reachable. Catalog and quote receive no key, prompt or file. */
function transport(fetch: MediaFetch, key: Redacted.Redacted<string>, signal: AbortSignal) {
  return async (
    path: "/models?type=image" | "/models?type=inpaint" | "/models?type=video" |
      "/image/edit" | "/image/generate" | "/video/quote" | "/video/queue" | "/video/retrieve",
    body?: MediaFields,
  ) => {
    signal.throwIfAborted()
    const publicRequest = path.startsWith("/models?") || path === "/video/quote"
    const timeout = publicRequest ? 20_000 : path.startsWith("/image/") ? 180_000 : 90_000

    const response = await fetch(veniceOrigin + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      headers: {
        ...(body && { "Content-Type": "application/json" }),
        ...(!publicRequest && { Authorization: "Bearer " + Redacted.value(key) }),
      },
      ...(body && { body: JSON.stringify(body) }),
    })

    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => undefined)

      if (path === "/video/retrieve") throw new MediaError("unconfirmed")

      if (response.status === 429) throw new MediaError("rate-limited")

      if (publicRequest) throw new MediaError("unavailable")

      if ([400, 401, 402, 403, 404, 413, 415, 422].includes(response.status)) throw new MediaError("rejected")
      throw new MediaError("unconfirmed")
    }

    return response
  }
}

type Request = ReturnType<typeof transport>

type Plan = NonNullable<ReturnType<typeof mediaPlan>>

/** One paid synchronous operation. A malformed response must not trigger a retry or a file write. */
async function image(request: Request, plan: Extract<Plan, { kind: "image" }>, input: MediaInput) {
  const result = await request(plan.endpoint, {
    ...plan.options,
    prompt: input.instruction,
    ...(input.image && { image: input.image }),
  })

  const type = typeOf(result)
  const bytes = await read(result, 20_000_000)

  if (!validateImage(bytes, type)) throw new MediaError("unconfirmed")

  return { type, bytes }
}

/** Queue exactly once. Only retrieval of the same ticket can repeat, never POST /video/queue. */
async function queueVideo(request: Request, plan: Extract<Plan, { kind: "video" }>, input: MediaInput) {
  const queued = await request("/video/queue", {
    ...plan.options,
    prompt: input.instruction,
    ...(input.image && { image_url: "data:image/png;base64," + input.image }),
  })

  const job = Option.getOrUndefined(ticket(await json(queued)))
  // This preset uses direct MP4 delivery. Never follow or forward an upstream download URL.

  if (!job || job.model !== plan.options.model || job.download_url != null) throw new MediaError("unconfirmed")
  return job
}

async function retrieve(request: Request, model: string, queue: string, signal: AbortSignal, expires = Infinity) {
  for (let attempt = 0; attempt < 84; attempt++) {
    if (attempt > 0) await wait(Math.min(10_000, Math.max(0, expires - Date.now())), undefined, { signal })
    if (Date.now() >= expires) throw new MediaError("video-missing")

    const response = await request("/video/retrieve", {
      model, queue_id: queue, delete_media_on_completion: false,
    })

    if (typeOf(response) === "video/mp4") {
      const bytes = await read(response, 80_000_000)

      if (Date.now() >= expires) throw new MediaError("video-missing")
      if (!validateVideo(bytes) || bytes.includes(queue)) throw new MediaError("unconfirmed")

      return { type: "video/mp4" as const, bytes }
    }

    if (Option.isNone(processing(await json(response)))) throw new MediaError("unconfirmed")
  }

  throw new MediaError("unconfirmed")
}

/** This path may only retrieve a sealed job. No catalog, new quote, prompt, source frame or second payment. */
async function resume(
  host: MediaHost,
  input: MediaInput,
  revision: string | undefined,
  key: Redacted.Redacted<string>,
  request: Request,
  signal: AbortSignal,
): Promise<MediaResult> {
  const store = host.video
  if (!store || !revision || input.operation !== "video" || input.path || input.image || input.instruction)
    throw new MediaError("video-missing")
  const saved = await store.load(input, revision).catch(() => undefined)
  if (!saved) throw new MediaError("video-missing")
  const { model, queue, usd, effort, expires } = saved.data
  const settings = efpVeniceMedia[effort].video + " · 5s"
  if (signal.aborted || !await host.confirm({ input: { ...input, effort }, model, usd, settings }, signal) || signal.aborted)
    throw new MediaError("cancelled")
  if (Date.now() >= expires) throw new MediaError("video-missing")
  try {
    const result = await retrieve(request, model, queue, signal, expires)
    signal.throwIfAborted()
    if (result.bytes.includes(Redacted.value(key))) throw new MediaError("unconfirmed")
    store.delivered(saved.claim, input.job, result.bytes)
    return { ...result, model, usd }
  } catch {
    throw new MediaError(Date.now() >= expires ? "video-missing" : "video-pending")
  }
}

/** Inspect public capabilities, ask locally, then admit just one operation under the existing sealed key. */
async function execute(
  host: MediaHost,
  original: MediaInput,
  key: Redacted.Redacted<string>,
  fetch: MediaFetch,
  signal: AbortSignal,
  revision?: string,
  queued?: VideoSettlement,
): Promise<MediaResult> {
  const secret = Redacted.value(key)
  const request = transport(fetch, key, signal)
  if (original.resume) return resume(host, original, revision, key, request, signal)
  if (original.operation === "video" && host.video && !revision) throw new MediaError("stale-profile")
  if (original.operation === "video" && host.video?.pending(original)) throw new MediaError("video-pending")
  const frame = original.image ? await outboundFrame(original.image).catch(() => undefined) : ""
  if (frame === undefined) throw new MediaError("invalid-input")
  const input = { ...original, image: frame }
  if ([input.instruction, input.path, input.project, input.session].some(value => value.includes(secret)) ||
      (input.image && Buffer.from(input.image, "base64").includes(secret))) throw new MediaError("invalid-input")
  const target = mediaTarget(input)
  const catalog = await request(`/models?type=${target.type}`)
  const plan = mediaPlan(target, await json(catalog, 4_194_304), input.instruction.length)

  if (!plan) throw new MediaError("unavailable")

  const usd = plan.kind === "image" ? plan.usd :
    Option.getOrUndefined(quote(await json(await request("/video/quote", plan.options))))?.quote

  if (!usd || usd > 100) throw new MediaError("unavailable")
  signal.throwIfAborted()

  if (!host.reserve(input.job, target.id, usd)) throw new MediaError("already-requested")
  let started = false
  let recorded = false
  const recovery = plan.kind === "video" ? host.video : undefined
  let claim: ReturnType<VideoRecovery["claim"]>
  const claimVideo = () => {
    if (!recovery || claim) return
    claim = recovery.claim(input)
    if (!claim) throw new MediaError("video-pending")
  }

  try {
    if (!await host.confirm({ input, usd, model: target.id, settings: plan.settings }, signal, claimVideo) || signal.aborted)
      throw new MediaError("cancelled")
    // With no budget the native dialog is the last boundary before committing the claim.
    claimVideo()
    if (claim && Date.now() >= claim.expires) throw new MediaError("cancelled")
    host.mark(input.job, "running")
    started = true
    const video = async (videoPlan: Extract<Plan, { kind: "video" }>) => {
      const job = await queueVideo(request, videoPlan, input)
      if (job.queue_id.includes(secret)) throw new MediaError("unconfirmed")
      if (recovery && claim && revision) {
        await recovery.record(claim, revision, job.model, input.effort, usd, job.queue_id, queued)
        recorded = true
      } else queued?.(usd)
      return retrieve(request, job.model, job.queue_id, signal, claim?.expires)
    }
    const result = plan.kind === "image" ? await image(request, plan, input) : await video(plan)
    signal.throwIfAborted()

    if (result.bytes.includes(Redacted.value(key))) throw new MediaError("unconfirmed")
    if (claim) recovery?.delivered(claim, input.job, result.bytes)
    host.mark(input.job, "succeeded")

    return { ...result, model: target.id, usd }
  } catch (error) {
    const failure = recorded ? (claim && Date.now() >= claim.expires ? "video-missing" : "video-pending") :
      error instanceof MediaError ? error.code : started ? "unconfirmed" : "cancelled"
    if (claim && (!started || failure === "rejected" || failure === "rate-limited")) recovery?.abandon(claim)
    host.mark(input.job, failure)
    throw new MediaError(failure)
  }
}

/** Compose the typed adapter with OS-only consent and a durable replay guard at the application boundary. */
export function veniceMediaAdapter(host: MediaHost): MediaAdapter {
  return {
    origin: veniceOrigin,
    run: (input, key, fetch, signal, confirm, revision, queued) => Effect.tryPromise({
      try: async scope => {
        const recovery = input.operation === "video" ? host.video : undefined
        const leave = recovery?.enter(input)
        if (recovery && !leave) throw new MediaError("busy")
        try {
          return await execute(confirm ? { ...host, confirm } : host, input, key, fetch,
            AbortSignal.any([scope, signal]), revision, queued)
        } finally {
          leave?.()
        }
      },
      catch: (error): MediaFailure => error instanceof MediaError ? error.code : "unavailable",
    }),
  }
}
