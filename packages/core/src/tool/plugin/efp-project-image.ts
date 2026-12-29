export * as EfpProjectImageTool from "./efp-project-image.js"

import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import {
  efpDesktopImageCommand,
  efpDesktopProviderId,
  efpDesktopVideoResumeCommand as resumeCommand,
  efpVideoResumeErrors,
  type EfpDesktopEffort,
} from "@opencode/schema/efp-desktop-runtime"
import { FileSystem } from "@opencode/schema/filesystem"
import type { Session as SessionSchema } from "@opencode/schema/session"
import { imageWarnings, type EfpMediaReceipt } from "@opencode/util/efp-media-receipt"
import { Effect, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { CodeModeTool } from "../../codemode/tool.js"
import { Environment } from "../../environment/index.js"
import { ManagedModel } from "../../managed-model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { sameEfpModelPin } from "../../session/efp-model-pin.js"
import { isEfpReviewRequest } from "../../session/efp-review.js"
import * as MediaUndo from "../../session/efp-media-undo.js"
import type { Tool } from "../../tool.js"
import { inspectImage } from "../efp-image-info.js"
import * as Files from "../efp-media-files.js"
import { acknowledgeVideo, exchange } from "../efp-media-response.js"

const name = "efp_project_image"
const command = efpDesktopImageCommand
const sessionName = /^ses_[a-zA-Z0-9_-]{1,128}$/
const marker = /(?<![\p{L}\p{N}_/#-])#efp-image(?![\p{L}\p{N}_/-])/gu
const protocol = [
  "For a mixed code and media task inspect existing references first, reuse unmodified assets and preserve originals.",
  "Use efp_project_image only for an explicitly requested edit, new image, video or exact copy. Keep media work in the parent.",
  "Never pass credentials, private context, paths, code or file contents in the visual instruction.",
  "Compare image and sourceImage with the project's expected dimensions, aspect ratio and transparency before integration.",
  "If warnings list lost transparency, changed aspect, animation or unverified pixels, resolve the risk with local checks or ask the user before replacing a reference.",
  "Use normal edit, write or patch tools for the integration so that the local file undo can track the change.",
  "If warnings include undo-unavailable, tell the user and do not claim automatic undo is possible.",
  "If warnings include video-ack-unconfirmed, report the saved path and the unconfirmed delivery. Never download it again.",
  "On video-pending, ask the user to run /" + resumeCommand + " manually in this chat later. Never run it yourself.",
  "Only after status saved use normal file tools to integrate the returned relative asset path in code or manifests.",
  "Read back the changed references and verify integration. Report the diff, checks and whether rendering is unverified.",
  "On refusal, error or uncertainty stop media work. Never retry, switch services or claim that an asset was created.",
].join(" ")

/** Exactly one local input for copy and edit, none for generate, optionally one starting frame for video. */
const Input = Schema.Struct({
  operation: Schema.Literals(["edit", "copy", "generate", "video"]),
  path: Schema.String.check(Schema.isMaxLength(512)).annotate({
    description: "Existing project-relative PNG/JPEG path with /, or empty for generation or text-only video.",
  }),
  instruction: Schema.String.check(Schema.isMaxLength(1500)).annotate({
    description: "Visual change or description only. Empty for an unchanged local copy.",
  }),
})
type Input = typeof Input.Type
interface Turn {
  readonly sessionID: SessionSchema.ID
  readonly id: string
  readonly effort: EfpDesktopEffort
  readonly call?: Tool.Context
}

function valid(input: Input) {
  const { operation, path, instruction } = input
  if (operation === "generate" && path) return false
  if (path ? !Files.projectPath(path) : operation === "edit" || operation === "copy") return false
  if (operation === "copy") return instruction === ""
  return (
    !!instruction.trim() &&
    instruction.length <= 1500 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(instruction) &&
    !/(?:-----BEGIN [\w ]*PRIVATE KEY|data:image\/|https?:\/\/|bearer\s+\S+|(?:api[_-]?key|password|token)\s*[:=])/i.test(instruction)
  )
}

const stop = (status: string) => ({ status, retry: false } as const)

/** The command accepts either a single path token or a quoted project path, never a shell expression. */
function parse(text: string): Input | undefined {
  const match = /^(?:"([^"\r\n]+)"|(\S+))\s+([\s\S]+)$/u.exec(text.trim())
  if (!match) return
  const input = { operation: "edit", path: match[1] ?? match[2], instruction: match[3].trim() } as const
  if (valid(input)) return input
}

/** Desktop-only plugin. Its private media transport cannot be defined in a project configuration. */
export const Plugin = {
  id: "opencode.tool.efp-project-image",
  effect: Effect.fn("EfpProjectImageTool.Plugin")(function* (ctx: Context) {
    const environment = yield* Environment.Service
    if (ctx.app.channel !== "efp" || environment.id !== Environment.localID || !environment.local || ctx.location.workspaceID)
      return
    const managed = yield* ManagedModel.Service
    const broker = managed.forProvider(efpDesktopProviderId)?.connection
    const media = broker?.media
    const root = Files.projectRoot(ctx.location.directory)
    if (!managed.active || !broker || !media || !root) return
    const saveTurnAsset = yield* MediaUndo.makeAssetSaver
    const bus = yield* Bus.Service
    const added = (file: string) =>
      bus.publish(FileSystem.Event.Changed, { file, event: "add" }, { location: ctx.location })
    // Keep folder creation and event delivery together even when the user stops the turn.
    // User consent and generation remain interruptible.
    const prepare = Effect.fnUntraced(function* () {
      const directories = yield* Effect.tryPromise(() => Files.prepare(root))
      for (const directory of directories) yield* added(directory)
      return true
    }, Effect.uninterruptible, Effect.orElseSucceed(() => false))
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service
    const scope = Files.digest(process.platform === "win32" ? root.toLowerCase() : root)
    const last = (id: SessionSchema.ID) => "asset:" + scope + ":" + id
    let busy = false

    /** Bind both manual and agent requests to this local parent session, independent of model arguments. */
    const build = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      if (!sessionName.test(sessionID)) return false
      const session = yield* sessions.get(sessionID).pipe(Effect.orElseSucceed(() => undefined))
      return !!session && session.id === sessionID && !session.parentID && !session.location.workspaceID &&
        session.location.directory === ctx.location.directory && session.metadata?.automation === undefined &&
        (session.agent === undefined || session.agent === Agent.defaultID)
    })

    /** A queued prompt does not unlock another job. Only a pinned, delivered top-level Build turn can do so. */
    const current = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      if (!(yield* build(sessionID))) return
      const pin = yield* sessions.efpModelPin(sessionID)
      if (!pin || pin.autoWorker || pin.manualWorker || pin.revision !== broker.revision ||
          pin.ref.providerID !== efpDesktopProviderId || !broker.permits(pin.ref.id, pin.ref.variant)) return
      const route = pin.autoEffort && broker.route(pin.autoEffort)
      if (route && route.decision !== pin.ref.id) return
      const [user] = yield* sessions
        .messagesWithRefs({ sessionID, type: "user", order: "desc", limit: 1 })
        .pipe(Effect.orElseSucceed(() => []))
      if (user?.type !== "user" || !sameEfpModelPin(pin, user.efpModelPin ?? undefined) ||
          user.metadata?.automation !== undefined || isEfpReviewRequest(user.text, user.metadata?.displayText)) return
      // Legacy turns with indistinguishable routes cannot safely authorize a media request.
      if (route && route.review === pin.ref.id && user.metadata?.efpAutoReview !== false) return
      return { id: user.id, sessionID, effort: pin.autoEffort ?? "standard" } satisfies Turn
    })

    /** Recheck a manual request after permission prompts, including unpinned activity during recovery. */
    const manual = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, resume: boolean) {
      if (!(yield* build(sessionID)) || (yield* sessions.efpModelPin(sessionID))) return false
      return !resume || !(yield* sessions.active).has(sessionID)
    })

    // Only the slash command can supply this sentinel. It is absent from the model's input schema.
    const run = Effect.fnUntraced(function* (input: Input | "resume", turn: Turn) {
      const resume = input === "resume"
      const { operation, path, instruction } = resume ? { operation: "video", path: "", instruction: "" } as const : input
      const { sessionID, effort, call } = turn
      if (resume && (call || effort !== "standard")) return stop("unavailable")
      const requester = call ? Permission.invocation(call) : { sessionID, agent: Agent.defaultID }
      const resource = "efp-media/" + operation
      const allowed = yield* permission.assertNotDenied({ ...requester, action: name, resources: [path || operation] })
        .pipe(Effect.isSuccess)
      if (!allowed) return stop(resume ? "permission-denied" : "unavailable")
      if (path) yield* ctx.permission.assert({ ...requester, action: "read", resources: [path] })
      const source = path
        ? yield* Effect.tryPromise(() => Files.source(root, path)).pipe(Effect.orElseSucceed(() => undefined))
        : undefined
      if (path && !source) return stop("invalid-input")
      const inspected = source
        ? yield* Effect.tryPromise(() => inspectImage(source.frame, source.bytes, operation !== "copy"))
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined
      const sourceImage = inspected?.image
      if (source && (!sourceImage || (operation !== "copy" && !inspected?.upload))) return stop("invalid-input")
      const animated = source?.frame.png?.animated
      const key = [root, sessionID, turn.id]
      const fingerprint = source?.sha ?? operation
      const job = Files.digest(JSON.stringify([...key, operation, fingerprint]))
      // One source, even under an alias or a different instruction, may only be attempted once per turn.
      const claim = "claimed:" + Files.digest(JSON.stringify([...key, fingerprint]))
      if (yield* ctx.storage.get(claim)) return stop("already-requested")
      yield* ctx.storage.set(claim, true)
      const targets = Files.targets(operation, path)
      yield* ctx.permission.assert({ ...requester, action: "edit", resources: targets })
      if (operation !== "copy") {
        if (!resume) yield* ctx.permission.assert({ ...requester, action: "generate_image", resources: [resource] })
        if (operation === "video")
          yield* ctx.permission.assert({ ...requester, action: "generate_video", resources: [resource] })
      }
      if (call ? (yield* current(sessionID))?.id !== turn.id : !(yield* manual(sessionID, resume)))
        return stop("stale-profile")
      if (source) {
        const valid = yield* Effect.tryPromise(async () => (await Files.source(root, path)).sha === source.sha)
          .pipe(Effect.orElseSucceed(() => false))
        if (!valid) return stop("invalid-input")
      }
      if (!resume && !(yield* prepare())) return stop("invalid-input")

      const requestScope = { project: root, session: sessionID, job }
      const save = Effect.fnUntraced(function* (bytes: Buffer, sha: string, asset: string) {
        const saved = call
          ? yield* saveTurnAsset({ root, userID: turn.id, call, asset, bytes, sha })
          : yield* Effect.tryPromise(() => Files.save(root, asset, bytes, sha)).pipe(
              Effect.map((receipt) => ({ receipt, undoAvailable: false })), Effect.orElseSucceed(() => undefined),
            )
        if (!saved) return
        yield* ctx.storage.set(last(sessionID), saved.receipt)
        // Desktop only watches open files. Announce new assets after read-back verification.
        yield* added(join(root, asset))
        // Keep the bounded local acknowledgement with the write, even if the turn is stopped.
        const acknowledged = operation !== "video" || (yield* Effect.tryPromise(() => acknowledgeVideo(media, requestScope, sha))
          .pipe(Effect.orElseSucceed(() => false)))
        if (!acknowledged) yield* Effect.logWarning("MP4 saved, but Desktop did not confirm delivery.", { asset })
        return { ...saved, acknowledged }
      }, Effect.uninterruptible)

      if (operation === "copy") {
        if (!source || !sourceImage) return stop("invalid-input")
        const saved = yield* save(source.bytes, source.sha, targets[0])
        if (!saved) return stop("unconfirmed")
        const warnings = imageWarnings(operation, sourceImage, sourceImage)
        if (animated) warnings.push("animated-source")
        if (call && !saved.undoAvailable) warnings.push("undo-unavailable")
        return {
          status: "saved", operation, asset: targets[0], effort, model: null, estimatedUsd: 0,
          bytes: source.bytes.length, sha256: source.sha, image: sourceImage, sourceImage,
          warnings,
        } as const satisfies EfpMediaReceipt
      }
      // Only this loopback envelope carries the trusted approval scope. No context or credentials come from the tool.
      const body = {
        ...requestScope,
        operation,
        effort,
        instruction: instruction.trim(),
        path,
        image: inspected?.upload?.toString("base64") ?? "",
        ...(resume && { resume: true as const }),
      }
      const output = yield* Effect.tryPromise((signal) => exchange(media, body, signal))
        .pipe(Effect.orElseSucceed(() => undefined))
      if (!output) return stop("unconfirmed")
      if (output.error !== undefined) return stop(output.error)
      if (resume && !(yield* manual(sessionID, true))) return stop("stale-profile")
      if (resume && !(yield* prepare())) return stop("invalid-input")
      const asset = targets.find((file) => file.endsWith("." + output.ext))
      if (!asset) return stop("unconfirmed")
      const saved = yield* save(output.bytes, output.sha, asset)
      if (!saved) return stop("unconfirmed")
      const warnings = imageWarnings(operation, sourceImage, output.image)
      if (call && !saved.undoAvailable) warnings.push("undo-unavailable")
      if (!saved.acknowledged) warnings.push("video-ack-unconfirmed")
      return {
        status: "saved", operation, asset, effort, model: output.model, estimatedUsd: output.estimatedUsd,
        bytes: output.bytes.length, sha256: output.sha,
        ...(sourceImage && { sourceImage }), ...(output.image && { image: output.image }),
        warnings,
      } as const satisfies EfpMediaReceipt
    })

    /** Hold the per-location gate through all prompts and the final durable receipt, including interruption. */
    const exclusive = Effect.fnUntraced(function* (input: Input | "resume", turn: Turn) {
      if (busy) return stop("busy")
      busy = true
      return yield* run(input, turn).pipe(Effect.ensuring(Effect.sync(() => { busy = false })))
    })

    yield* ctx.session.hook("prompt", (event) => Effect.gen(function* () {
      if (!event.prompt.text.includes("#efp-image") || !(yield* build(event.sessionID))) return
      const record = yield* ctx.storage.get(last(event.sessionID))
      if (typeof record !== "string") return
      const path = yield* Effect.tryPromise(() => Files.verified(root, record))
        .pipe(Effect.orElseSucceed(() => undefined))
      event.prompt.text = event.prompt.text.replace(marker, path ?? "[Файл #efp-image изменён или недоступен. Запроси новый путь.]")
    }))

    yield* ctx.session.hook("context", (event) => Effect.gen(function* () {
      if (!event.tools[name]) return
      if (event.agent !== Agent.defaultID || !(yield* current(event.sessionID))) {
        delete event.tools[name]
        return
      }
      event.system.push({ type: "text", text: protocol })
    }))
    const hide = (event: SessionHooks["context"]) => Effect.sync(() => { delete event.tools[name] })
    yield* ctx.session.hook("generate", hide)
    yield* ctx.session.hook("compaction", hide)

    yield* ctx.tool.transform((editor) => editor.add({
      name,
      description:
        "Create a verified new project asset in assets/efp. Copy a PNG/JPEG locally, edit it, generate an image or request a video. Paid operations require explicit Desktop confirmation. Never retry.",
      input: Input,
      options: { codemode: false },
      execute: (input, call) => Effect.gen(function* () {
        if (call.automation || call.codemode || call.agent !== Agent.defaultID || (yield* CodeModeTool.Parent))
          return { content: JSON.stringify(stop("unavailable")) }
        if (!valid(input)) return { content: JSON.stringify(stop("invalid-input")) }
        const turn = yield* current(call.sessionID)
        if (!turn) return { content: JSON.stringify(stop("stale-profile")) }
        const result = yield* exclusive(input, { ...turn, call })
        return { content: JSON.stringify(result) }
      }),
    })).pipe(Effect.orDie)

    // A user-invoked command does not start a chat turn, inherit its attachments or accept a provider URL.
    yield* ctx.command.transform((editor) => editor.add({
      name: command,
      description: 'Edit a project PNG/JPEG with Desktop confirmation. Use "relative path" followed by the visual change.',
      execute: ({ sessionID, prompt }) => Effect.gen(function* () {
        const input = parse(prompt.text)
        if (!input || prompt.files?.length || prompt.skills?.length || prompt.agents?.length)
          return yield* new ToolFailure({ message: 'Usage: /' + command + ' "assets/portrait.png" <visual change>' })
        if ((yield* CodeModeTool.Parent) || !(yield* build(sessionID)))
          return yield* new ToolFailure({ message: "Use a top-level Desktop Build session." })
        if (yield* sessions.efpModelPin(sessionID))
          return yield* new ToolFailure({ message: "Finish the current task before starting a manual edit." })
        const result = yield* exclusive(input, { sessionID, id: randomUUID(), effort: "standard" })
        if (result.status !== "saved") return yield* new ToolFailure({ message: "Media request stopped: " + result.status })
      }),
    }))

    yield* ctx.command.transform((editor) => editor.add({
      name: resumeCommand,
      description: "Retrieve a pending video in this Build chat without generating again. No arguments. Find the MP4 in assets/efp or use #efp-image.",
      execute: ({ sessionID, prompt }) => Effect.gen(function* () {
        if (prompt.text.trim() || prompt.files?.length || prompt.skills?.length || prompt.agents?.length)
          return yield* new ToolFailure({ message: efpVideoResumeErrors.arguments })
        if ((yield* CodeModeTool.Parent) || !(yield* manual(sessionID, true)))
          return yield* new ToolFailure({ message: efpVideoResumeErrors.scope })
        const result = yield* exclusive("resume", { sessionID, id: randomUUID(), effort: "standard" }).pipe(
          Effect.mapError(() => new ToolFailure({ message: efpVideoResumeErrors.permission })),
        )
        if (result.status === "video-pending")
          return yield* new ToolFailure({ message: efpVideoResumeErrors.pending })
        if (result.status === "video-missing")
          return yield* new ToolFailure({ message: efpVideoResumeErrors.missing })
        if (result.status === "cancelled") return yield* new ToolFailure({ message: efpVideoResumeErrors.cancelled })
        if (result.status === "permission-denied") return yield* new ToolFailure({ message: efpVideoResumeErrors.permission })
        if (!("warnings" in result)) return yield* new ToolFailure({ message: "Video retrieval stopped: " + result.status })
        if (result.warnings.includes("video-ack-unconfirmed"))
          return yield* new ToolFailure({ message: efpVideoResumeErrors.delivery })
      }),
    }))
  }),
}

/** Only the local Bun runtime can register the managed media tool and its native decoder. */
export const Plugins = [Plugin] as const
