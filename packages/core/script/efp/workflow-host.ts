import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AIError, InvalidRequestError, LanguageModel, LLMClient, LLMEvent } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { AbsolutePath } from "@opencode/schema/schema"
import { Location } from "@opencode/schema/location"
import { Model } from "@opencode/schema/model"
import { Session as SessionSchema } from "@opencode/schema/session"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer, Result, Semaphore, Stream } from "effect"
import { EmbeddedHost } from "../../../sdk/src/internal/host"
import { Config } from "../../src/config"
import { llmClient } from "../../src/effect/app-node-platform"
import { SessionExecution } from "../../src/session/execution"
import { SessionRunnerModel } from "../../src/session/runner/model"
import type { Session } from "../../src/session"
import { CodeRuntimeError, type CodeAgent, type CodeRequest, type CodeHostOptions } from "./workflow/code-runtime"
import { validCodeSessionPrefix, type CodeSession } from "./workflow/code-receipt"
import { makeProviderText, type ProviderTextConfig, type ProviderTextOptions, type ProviderTextResult } from "./workflow/provider-text"

const unavailable = () => new CodeRuntimeError({ code: "opencode-unavailable" })
const incomplete = () => new CodeRuntimeError({ code: "opencode-incomplete" })
const denied = () => new AIError({ reason: new InvalidRequestError({ message: "No authorized workflow step" }) })

/** The runner may spend one provider call per admitted ID, including on retries. */
interface Dispatch {
  readonly id: string
  readonly request: CodeRequest
  sent: boolean
  dispatched?: boolean
  readonly audit?: boolean
  result?: ProviderTextResult
  failure?: CodeRuntimeError
}

/** Forward only the exact admitted payload, excluding ambient instructions and tool declarations. */
type RoleConfig = (role: CodeSession["role"]) => ProviderTextConfig
function transport(select: RoleConfig, options?: ProviderTextOptions) {
  let active: Dispatch | undefined
  const provider = (config: ProviderTextConfig) => makeProviderText(config, {
    ...options,
    fetch: async (url, init) => {
      const job = active
      if (!job || !job.sent || job.dispatched || init?.signal?.aborted || typeof init?.body !== "string") throw denied()
      job.dispatched = true
      // Commit the grant before any request bytes can leave. A failed or interrupted commit never sends.
      const recorded = await Effect.runPromise(Effect.result(job.request.account({
        kind: "dispatch", role: job.audit ? "audit" : job.request.role, workerIndex: job.request.workerIndex,
        providerId: config.provider, modelId: config.model,
        outputTokens: job.request.maxTokens, bytes: Buffer.byteLength(init.body),
      })), { signal: init.signal ?? undefined })
      if (Result.isFailure(recorded)) {
        job.failure = recorded.failure
        throw denied()
      }
      if (active !== job || init.signal?.aborted) throw denied()
      return (options?.fetch ?? fetch)(url, init)
    },
  })
  const stream: Context.Service.Shape<typeof LLMClient.Service>["stream"] = (input) =>
    Stream.unwrap(Effect.gen(function* () {
      const job = active
      const user = input.messages.findLast((message) => message.role === "user")
      if (!job || job.sent) return yield* denied()
      // A model reference can be identical across connections. Only the admitted role selects credentials.
      const config = select(job.request.role)
      if (input.model.id !== config.model || input.model.provider !== config.provider ||
          !user || user.id !== job.id) return yield* denied()
      const part = user.content.find((part) => part.type === "text" && part.text === job.request.text)
      if (part?.type !== "text") return yield* denied()
      job.sent = true
      const result = yield* provider(config).generate(part.text, {
        system: job.request.system, maxTokens: job.request.maxTokens, output: job.request.output,
      }).pipe(Effect.mapError((error) => {
        job.failure ??= new CodeRuntimeError({ code: error.code })
        return denied()
      }))
      yield* job.request.account({ kind: "settle", usage: result.usage }).pipe(Effect.mapError((error) => {
        job.failure = error
        return denied()
      }))
      job.result = result
      return Stream.fromIterable([
        LLMEvent.textStart({ id: job.id }),
        LLMEvent.textDelta({ id: job.id, text: result.text }),
        LLMEvent.textEnd({ id: job.id }),
        LLMEvent.finish({ reason: "stop", ...(result.usage && { usage: result.usage }) }),
      ])
    }))
  return {
    layer: Layer.succeed(LLMClient.Service, {
      stream,
      generate: () => Effect.fail(denied()),
      compact: () => Effect.fail(denied()),
    }),
    /** Close the grant on all exits, before the next role can be selected. */
    run: (job: Dispatch, start: Effect.Effect<void, unknown>) => Effect.acquireUseRelease(
      Effect.sync(() => { active = job }),
      () => start.pipe(Effect.mapError(() => job.failure ?? incomplete())),
      () => Effect.sync(() => { active = undefined }),
    ),
  }
}

/** Pin the trusted connection and disallow title, compaction and other auxiliary requests. */
function workflowModel(select: RoleConfig) {
  const resolve = (config: ProviderTextConfig) => SessionRunnerModel.resolved(
    LanguageModel.make({ provider: config.provider, id: config.model, route: OpenAIChat.route }),
    { capabilities: { tools: false, input: ["text"], output: ["text"] }, cost: [], limit: { context: 100_000, output: 6_000 } },
  )
  const models = { decision: resolve(select("decision")), developer: resolve(select("developer")), reviewer: resolve(select("reviewer")) }
  const matching = (session: Session.Info) => Object.values(models).find(({ ref }) =>
    session.model?.providerID === ref.providerID && session.model.id === ref.id)
  const layer = Layer.succeed(SessionRunnerModel.Service, {
    select: (session) => {
      const ref = matching(session)?.ref
      return ref ? Effect.succeed({ info: Model.Info.default(ref.providerID, ref.id), variant: undefined })
        : Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id }))
    },
    resolve: (session, _, request) => {
      const resolved = matching(session)
      return request.kind === "primary" && resolved ? Effect.succeed(resolved)
        : Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id }))
    },
  })
  return { models, layer }
}

/** Legacy developers have their own unnumbered slot, distinct from worker zero. */
function sessionKey(step: Pick<CodeSession, "role" | "workerIndex">) {
  return step.workerIndex === undefined ? step.role : `${step.role}:${step.workerIndex}`
}

/** Admit only the next step, including after a checkpoint. Review closes the session family. */
function canDispatch(traces: ReadonlyMap<string, CodeSession>, request: CodeRequest, reusePlan = false) {
  if (!validCodeSessionPrefix([...traces.values()], reusePlan) || traces.has("reviewer")) return false
  if (request.role !== "developer" && request.workerIndex !== undefined) return false
  if (traces.get("decision")?.stepIds.length !== (reusePlan ? 1 : 2)) return request.role === "decision"
  if (request.role === "reviewer") return traces.size >= 2
  if (request.role !== "developer") return false
  if (request.workerIndex === undefined) return traces.size === 1
  return !traces.has("developer") && request.workerIndex === traces.size - 1 && request.workerIndex < 4
}

/** One in-memory SDK host per attempt. It closes before its private profile is removed. */
export const openCodeAgent = Effect.fnUntraced(function* (config: ProviderTextConfig, options?: ProviderTextOptions, mode?: CodeHostOptions) {
  const profile = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), "efp-workflow-host-")), catch: unavailable }),
    (directory) => Effect.tryPromise(() => rm(directory, { force: true, recursive: true })).pipe(Effect.ignore),
  )
  const select: RoleConfig = (role) => {
    const selected = mode?.connections?.[role] ?? config
    return {
      ...selected, model: mode?.receipt.models?.[role] ?? selected.model,
      responseFormat: mode?.receipt.manual?.[role] ? undefined : selected.responseFormat,
    }
  }
  const connection = transport(select, options)
  const model = workflowModel(select)
  const permissions = [{ action: "*", resource: "*", effect: "deny" }] as const
  const host = yield* Effect.acquireRelease(
    EmbeddedHost.create({
      config: { project: false, claude: false, directory: join(profile, "config") },
      instructions: { claude: false },
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false, fff: false },
      fetch: () => Promise.reject(new Error("Workflow host network disabled")),
    }, { overrides: [
      // The service has its own policy. Never let installed prompt hooks see an admitted source file.
      Config.node.replace(Config.configured({
        global: false, system: false, project: false, claude: false, content: JSON.stringify({ snapshots: false, permissions }),
      })),
      Global.node.replace(Global.layerWith({
        home: profile, config: join(profile, "config"), data: join(profile, "data"), state: join(profile, "state"),
        cache: join(profile, "cache"), bin: join(profile, "bin"), log: join(profile, "log"),
        repos: join(profile, "repos"), tmp: join(profile, "tmp"),
      })),
      llmClient.replace(connection.layer),
      SessionExecution.node.replace(SessionExecution.configured("host")),
      SessionRunnerModel.node.replace(model.layer),
    ] }).pipe(Effect.mapError(unavailable)),
    (host) => Effect.promise(host.close),
  )
  const sessions = host.sessions
  const members = new Map<string, Session.Info>()
  const traces = new Map<string, CodeSession>()
  if (!mode?.audit) for (const trace of mode?.receipt.sessions ?? []) {
    const key = sessionKey(trace)
    if (traces.has(key)) return yield* incomplete()
    traces.set(key, trace)
  }
  // Serialize admission, dispatch and both journal writes under the host's single transport grant.
  const gate = yield* Semaphore.make(1)
  const send = Effect.fnUntraced(function* (request: CodeRequest) {
    const { role, directory, workerIndex } = request
    const key = sessionKey(request)
    if (mode?.audit ? key !== "reviewer" || traces.size !== 0 : !canDispatch(traces, request, mode?.receipt.repair?.reusePlan))
      return yield* incomplete()
    // Restore only the parent identity. Each provider turn receives a self-contained, validated input.
    const restored = traces.get("decision")
    if (restored && !members.has("decision")) {
      const decision = yield* sessions.create({
        id: SessionSchema.ID.make(restored.sessionId), location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
        model: model.models.decision.ref, permissions, title: "Workflow / decision",
      }).pipe(Effect.mapError(unavailable))
      members.set("decision", decision)
    }
    const parent = members.get("decision")
    const previous = traces.get(key)
    const session = members.get(key) ?? (yield* sessions.create({
      ...(parent ? { parentID: parent.id } : { location: Location.Ref.make({ directory: AbsolutePath.make(directory) }) }),
      model: model.models[role].ref, permissions, title: "Workflow / " + key,
    }).pipe(Effect.mapError(unavailable)))
    members.set(key, session)
    const sessionID = session.id
    const prompt = yield* sessions.prompt({ sessionID, text: request.text, resume: false }).pipe(Effect.mapError(incomplete))
    const trace = {
      ...previous, role, ...(workerIndex !== undefined && { workerIndex }),
      sessionId: sessionID, ...(session.parentID && { parentSessionId: session.parentID }),
      messageIds: [...(previous?.messageIds ?? []), prompt.id], stepIds: previous?.stepIds ?? [],
    }
    traces.set(key, trace)
    yield* request.record([...traces.values()]).pipe(Effect.mapError(incomplete))
    const job: Dispatch = { id: prompt.id, request, sent: false, audit: mode?.audit }
    yield* connection.run(job, sessions.resume(sessionID).pipe(Effect.andThen(sessions.wait(sessionID)))).pipe(
      Effect.onInterrupt(() => sessions.interrupt(sessionID, { resume: false }).pipe(Effect.asVoid)),
    )
    if (job.failure) return yield* job.failure
    const history = yield* sessions.context(sessionID).pipe(Effect.mapError(incomplete))
    const index = history.findIndex((entry) => entry.id === prompt.id && entry.type === "user")
    const turn = history.slice(index + 1)
    const answers = turn.filter((entry) => entry.type === "assistant")
    const reply = answers[0]
    const idle = turn.find((entry) => entry.type === "idle")
    if (index === -1 || answers.length !== 1 || !reply || reply.error || reply.finish !== "stop" ||
        idle?.outcome !== "succeeded" || !job.result || reply.content.some((part) => part.type !== "text"))
      return yield* incomplete()
    const text = reply.content.map((part) => part.type === "text" ? part.text : "").join("")
    if (!text || text !== job.result.text) return yield* incomplete()
    traces.set(key, { ...trace, stepIds: [...trace.stepIds, reply.id] })
    yield* request.record([...traces.values()]).pipe(Effect.mapError(incomplete))
    return { text, usage: job.result.usage }
  })
  return { send: (request) => gate.withPermit(send(request)) } satisfies CodeAgent
})
