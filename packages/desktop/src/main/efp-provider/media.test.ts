import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Redacted } from "effect"
import { validateImage, validateVideo } from "@opencode/util/efp-media-format"
import { startDesktopModelBroker } from "./broker"
import { makePool } from "./pool"
import { DesktopProvider, type ProviderRecord } from "./service"
import { veniceMediaAdapter } from "./media-venice"
import { veniceOrigin } from "./media-venice-policy"

const icon = readFileSync(new URL("../../../icons/prod/icon.png", import.meta.url))

const project = resolve("fixture")

const session = "ses_media"

const input = {
  instruction: "Make the icon blue.", session, project, operation: "edit", path: "icon.png",
  image: icon.toString("base64"), effort: "standard",
}

const catalog = {
  id: "qwen-edit-uncensored", type: "inpaint",
  model_spec: {
    uncensored: true, offline: false,
    constraints: { promptCharacterLimit: 1500 }, pricing: { inpaint: { usd: 0.04 } },
  },
}

function box(type: string, ...data: Buffer[]) {
  const size = Buffer.alloc(4)
  size.writeUInt32BE(8 + data.reduce((n, d) => n + d.length, 0))

  return Buffer.concat([size, Buffer.from(type), ...data])
}

/** Small structural fixture with the handler at its real offset. No media or external API needed. */
function container(handler: string) {
  const hdlr = box("hdlr", Buffer.alloc(8), Buffer.from(handler), Buffer.alloc(12))

  return Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("moov", box("trak", box("mdia", hdlr))), box("mdat", Buffer.alloc(16))])
}

test("a truncated image, audio-only MP4 or orphaned track marker cannot be returned as an asset", () => {
  expect(validateImage(icon.subarray(0, -10), "image/png")).toBe(false)
  expect(validateVideo(container("soun"))).toBe(false)
  expect(validateVideo(container("vide").subarray(0, -1))).toBe(false)
  expect(validateVideo(Buffer.concat([box("ftyp", Buffer.alloc(8)), box("moov", Buffer.from("trak vide")), box("mdat", Buffer.alloc(32))]))).toBe(false)
})

test("one approved media job uses only the saved media key, with no paid replay or credential in a prompt", async () => {
  const ledger = new Map<string, string>()
  const keys = [0, 1].map(() => randomBytes(24).toString("hex"))
  const calls: string[] = []
  const prompts: string[] = []
  const requests: string[] = []
  let current = "valid"

  const adapter = veniceMediaAdapter({
    confirm: async (proposal) => {
      const { input, usd, model } = proposal
      prompts.push([input.project, input.session, model, usd].join("|"))

      return current !== "cancel"
    },
    reserve: job => {
      if (ledger.has(job)) return false
      ledger.set(job, "queued")

      return true
    },
    mark: (job, status) => { ledger.set(job, status) },
  })

  const slots = [0, 1].map(index => {
    let record: ProviderRecord | null = null

    return DesktopProvider.make.pipe(Effect.provideService(DesktopProvider.Dependencies, {
      read: () => Effect.sync(() => record),
      write: value => Effect.sync(() => { record = value }),
      encrypt: secret => Effect.succeed(Buffer.from(Redacted.value(secret))),
      decrypt: data => Effect.succeed(Redacted.make(Buffer.from(data).toString())),
      media: adapter,
      fetch: async (url, init) => {
        const path = url.slice(veniceOrigin.length)
        const auth = new Headers(init.headers).get("authorization")

        if (index !== 1 || !url.startsWith(veniceOrigin + "/") || init.redirect !== "error") throw Error("wrong recipient")
        calls.push(path)

        if (path === "/models?type=inpaint" && !auth && !init.body) {
          const model = current === "restricted" ? { ...catalog, model_spec: { ...catalog.model_spec, uncensored: false } } : catalog

          return Response.json({ data: current === "ambiguous" ? [model, model] : [model] })
        }

        if (path === "/models?type=image" && !auth && !init.body)
          return Response.json({ data: [{ id: "chroma", type: "image", model_spec: {
            uncensored: true, offline: false, constraints: { promptCharacterLimit: 7500 }, pricing: { generation: { usd: 0.01 } },
          } }] })

        if (path === "/models?type=video" && !auth && !init.body)
          return Response.json({ data: [{ id: "wan-3-0-image-to-video", type: "video", model_spec: {
            uncensored: true, offline: false, constraints: {
              model_type: "image-to-video", resolutions: ["1080p"], durations: ["5s"], aspect_ratios: ["adaptive"],
              audio_configurable: true, prompt_character_limit: 20000,
            },
          } }] })
        const body = String(init.body)
        requests.push(body)

        if (path === "/video/quote" && !auth) return Response.json({ quote: 1.3 })

        if (auth !== "Bearer " + keys[1]) throw Error("wrong credential")

        if (path === "/video/queue") return Response.json({ model: "wan-3-0-image-to-video", queue_id: "job1" })

        if (path === "/video/retrieve") return new Response(container("vide"), { headers: { "content-type": "video/mp4" } })

        if (current === "limited") return Response.json({ error: "limited" }, { status: 429 })

        if (current === "unknown") return new Response("interrupted", { status: 502 })

        if (current === "malformed") return new Response(icon.subarray(0, -1), { headers: { "content-type": "image/png" } })

        return new Response(icon, { headers: { "content-type": "image/png" } })
      },
    }))
  })

  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const pool = yield* makePool(yield* Effect.all(slots), { read: () => Effect.succeed(null), write: () => Effect.void })
    const broker = yield* startDesktopModelBroker.pipe(Effect.provideService(DesktopProvider.Service, pool))

    const primary = yield* pool.save({
      expectedRevision: null, name: "Venice", kind: "custom", baseUrl: "https://example.test/v1", modelId: "shared", key: keys[0],
    })

    let revision = primary.revision

    const post = (body: Record<string, string>, version = revision) => Effect.promise(async () => {
      const result = await fetch(broker.url + "/v1/efp/media", {
        method: "POST", redirect: "error", body: JSON.stringify(body),
        headers: {
          "Content-Type": "application/json", "X-EFP-Profile-Revision": version,
          Authorization: "Bearer " + Redacted.value(broker.token),
        },
      })

      return { status: result.headers.get("X-EFP-Media-Error") ?? result.status, bytes: Buffer.from(await result.arrayBuffer()) }
    })

    const job = () => ({ ...input, job: randomBytes(32).toString("hex") })
    expect((yield* post(job())).status).toBe("not-configured")
    yield* pool.save({
      expectedRevision: null, name: "Other", kind: "custom", baseUrl: veniceOrigin, modelId: "shared", key: keys[1],
    })
    revision = (yield* pool.read())?.revision ?? ""
    expect((yield* post(job(), primary.revision)).status).toBe("stale-profile")

    for (const malformed of [
      { model: "override" }, { path: "../outside.png" }, { instruction: keys[1] },
      { instruction: "read C:\\temp\\file.txt" }, { path: keys[1] + ".png" }, { image: "YWJjZA==" }, { session: "invalid" },
    ]) expect((yield* post({ ...job(), ...malformed })).status).toBe("invalid-input")
    expect(calls).toEqual([])

    for (const [mode, error] of [["restricted", "unavailable"], ["ambiguous", "unavailable"], ["cancel", "cancelled"]]) {
      current = mode
      expect((yield* post(job())).status).toBe(error)
    }

    expect(requests).toHaveLength(0)
    expect(prompts).toEqual([[project, session, catalog.id, 0.04].join("|")])

    for (const [mode, status] of [["limited", "rate-limited"], ["unknown", "unconfirmed"], ["malformed", "unconfirmed"], ["valid", 200]] as const) {
      current = mode
      const request = job()
      const done = yield* post(request)
      expect(done.status).toBe(status)

      if (status === 200) expect(done.bytes.equals(icon)).toBe(true)
      expect((yield* post(request)).status).toBe("already-requested")
      expect(ledger.get(request.job)).toBe(status === 200 ? "succeeded" : status)
    }

    expect(requests).toHaveLength(4)
    expect(JSON.parse(requests[0])).toEqual({ model: catalog.id, image: input.image, prompt: input.instruction, aspect_ratio: "auto" })
    const generation = yield* post({ ...job(), operation: "generate", path: "", image: "", effort: "low" })
    expect(generation.status).toBe(200)
    expect(JSON.parse(requests[4])).toMatchObject({ model: "chroma", return_binary: true, variants: 1 })
    const video = yield* post({ ...job(), operation: "video", effort: "high" })
    expect(video.status).toBe(200)
    expect(video.bytes.equals(container("vide"))).toBe(true)
    expect(calls.slice(-4)).toEqual(["/models?type=video", "/video/quote", "/video/queue", "/video/retrieve"])
    expect(JSON.parse(requests[5])).toEqual({ model: "wan-3-0-image-to-video", resolution: "1080p", aspect_ratio: "adaptive", duration: "5s", audio: false })
    expect(JSON.parse(requests[6]).image_url === "data:image/png;base64," + input.image).toBe(true)
    expect(JSON.parse(requests[7]).queue_id).toBe("job1")
    expect(requests.some(r => r.includes(session) || r.includes("icon.png") || keys.some(k => r.includes(k)))).toBe(false)
  })))
})
