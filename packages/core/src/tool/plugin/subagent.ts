export * as SubagentTool from "./subagent.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Predicate, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { isEfpReviewRequest } from "../../session/efp-review.js"
import { StepFailedError } from "../../session/error.js"
import * as EfpVerification from "../../session/efp-verification.js"
import { namesFile } from "../../session/efp-worker-edit.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { SubagentDepth } from "../../session/subagent-depth.js"
import { SubagentJob } from "../../session/subagent-job.js"

export const name = "subagent"

const backgroundResult = (sessionID: SessionSchema.ID) => ({
  sessionID,
  status: "running" as const,
  output: [
    `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.`,
    "DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.",
    "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
  ].join("\n"),
})

export const Input = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.",
  }),
  description: Schema.String.annotate({ description: "A short 3-5 word label for the task, displayed to the user" }),
  prompt: Schema.String.annotate({ description: "The task for the subagent to perform" }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'NEVER set this unless the user explicitly asks for a particular model or variant. It must be a chat model; image and decision models can\'t run subagents. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID: look the model up with the models tool, filtering to your own provider first.',
  }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({
    description: "Send a follow-up to an existing subagent, running or finished. Omit to start a new one.",
  }),
})

export const Output = Schema.Struct({
  sessionID: SessionSchema.ID,
  status: Schema.Literals(["running", "completed"]),
  output: Schema.String,
})
export const description = [
  "Spawns an agent in a child session to work on the specified task.",
  'Outside managed Auto and Manual calls, subagents run in the background: the call returns immediately with a sessionID, and you receive a `<background-result kind="subagent">` message each time the child goes idle, including after later work.',
  "Keep working on non-overlapping tasks, or briefly tell the user what you launched and end your response. Do not sleep, poll, or proactively check on the child's progress.",
  "New child sessions start with fresh context, so include all relevant context and instructions when you don't pass a sessionID.",
  "Pass the returned sessionID to continue that specific child conversation. A follow-up to a running child joins its current run.",
].join("\n")

export const Plugin = {
  id: "opencode.tool.subagent",
  effect: Effect.fn("SubagentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const models = yield* Model.Service
    const subagents = yield* SubagentJob.Service

    const resolveModel = (input: string) => resolveModelRef(models, input)

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                  ),
                )
              const limit = yield* SubagentDepth.reached(parent, sessions, config).pipe(
                Effect.mapError(
                  (error) => new ToolFailure({ message: `Parent session not found: ${error.sessionID}`, error }),
                ),
              )
              if (limit !== undefined)
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`,
                })
              const agent = yield* agents.resolve(input.agent)
              if (agent === undefined) return yield* new ToolFailure({ message: `Unknown agent: ${input.agent}` })
              if (agent.mode === "primary")
                return yield* new ToolFailure({ message: `Agent ${input.agent} cannot run as a subagent` })
              yield* permission
                .assert({
                  action: name,
                  resources: [agent.id],
                  save: [agent.id],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: `Subagent denied: ${agent.id}`, error })))

              const existing =
                input.sessionID === undefined
                  ? undefined
                  : yield* sessions
                      .get(input.sessionID)
                      .pipe(
                        Effect.mapError(
                          (error) =>
                            new ToolFailure({ message: `Subagent session not found: ${input.sessionID}`, error }),
                        ),
                      )
              if (existing !== undefined && existing.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is not a child of the current session`,
                })
              const parentPin = yield* sessions.efpModelPin(parent.id)
              if (parentPin?.autoEffort && !parentPin.workerModelId)
                return yield* new ToolFailure({ message: "No worker is assigned for the current Auto effort." })
              if (parentPin && input.model !== undefined)
                return yield* new ToolFailure({
                  message: parentPin.autoEffort
                    ? "Omit the model argument to use the assigned Auto worker."
                    : "Omit the model argument to use the selected Manual model.",
                })
              const workerPin =
                parentPin?.autoEffort && parentPin.workerModelId
                  ? {
                      ref: Model.Ref.make({
                        providerID: parentPin.ref.providerID,
                        id: Model.ID.make(parentPin.workerModelId),
                      }),
                      revision: parentPin.revision,
                      autoEffort: parentPin.autoEffort,
                      autoWorker: true as const,
                    }
                  : undefined
              // A synchronous Manual handoff cannot attach to a drain which may have finished reading its inbox.
              const running =
                existing !== undefined &&
                ((yield* sessions.active).has(existing.id) || (yield* jobs.get(existing.id))?.status === "running")
              if (running && parentPin)
                return yield* new ToolFailure({ message: "Wait for the current subagent to finish before continuing." })
              if (existing) {
                const childPin = yield* sessions.efpModelPin(existing.id, "latest")
                if (workerPin || childPin?.autoWorker)
                  return yield* new ToolFailure({
                    message: "Start a new worker with a focused brief for this Auto call.",
                  })
              }
              const delegation = workerPin ?? (parentPin && { ...parentPin, manualWorker: true as const })
              const override =
                delegation?.ref ?? (input.model === undefined ? undefined : yield* resolveModel(input.model))
              // Continuing with a different agent switches the child, mirroring create semantics
              // where an explicit model wins over the agent's configured model, which wins over the inherited one.
              if (existing !== undefined) {
                const switched = existing.agent !== agent.id
                const model = override ?? (switched ? agent.model : undefined)
                yield* Effect.all([
                  switched ? sessions.switchAgent({ sessionID: existing.id, agent: agent.id }) : Effect.void,
                  model === undefined ? Effect.void : sessions.switchModel({ sessionID: existing.id, model }),
                ]).pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to switch subagent session: ${existing.id}`, error }),
                  ),
                )
              }

              const task = workerPin ? yield* EfpVerification.Current : undefined
              const verify = task && !isEfpReviewRequest(input.prompt)
              const assignment = task?.assignment
              if (
                assignment &&
                (!verify ||
                  agent.id !== "general" ||
                  !assignment.prompt ||
                  !namesFile(input.prompt, assignment.file) ||
                  !task.claim?.())
              )
                return yield* new ToolFailure({
                  message:
                    "Cannot bind this worker to the user's target and current source. Check the original request and permitted reads before delegating.",
                })
              const brief = assignment?.prompt ?? input.prompt
              const model = override ?? agent.model ?? parent.model
              const child =
                existing ??
                (yield* sessions
                  .create({
                    parentID: context.sessionID,
                    title: input.description,
                    agent: agent.id,
                    model,
                  })
                  .pipe(
                    Effect.mapError(
                      (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                    ),
                  ))

              // A child that is not draining yet must be admitted without waking: the job's resume
              // owns the start, so the period cannot run before its boundary is registered.
              yield* context.progress({ sessionID: child.id, status: "running" })

              const accepted = yield* sessions
                .prompt({
                  sessionID: child.id,
                  text:
                    existing === undefined
                      ? ["You are a subagent spawned by another session.", brief].join("\n")
                      : brief,
                  efpDelegation: delegation,
                  ...(workerPin ? { metadata: { efpAutoReview: !verify } } : {}),
                  ...(running && !delegation ? {} : { resume: false }),
                })
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to prompt subagent: ${child.id}`, error }),
                  ),
                )

              // A background notification after idle would resume the parent without its active model pin.
              if (delegation) {
                const role = workerPin ? "Auto worker" : "Manual subagent"
                const run = sessions.resume(child.id)
                const line =
                  verify && existing === undefined ? EfpVerification.lineWaiter(accepted.id, task, brief) : undefined
                const wait = workerPin
                  ? SubagentCompletion.awaitAutoWorker(child.id, context.sessionID, run, line)
                  : run
                yield* wait.pipe(
                  Effect.onInterrupt(() => sessions.interrupt(child.id)),
                  Effect.mapError((error) => {
                    if (
                      error instanceof StepFailedError &&
                      (error.error.type === "provider.content-filter" ||
                        error.error.type === "efp.verification-incomplete")
                    )
                      task?.onUnverifiedWorker?.()
                    return new ToolFailure({ message: `${role} did not complete: ${child.id}`, error })
                  }),
                )
                const messages = yield* sessions
                  .messages({
                    sessionID: child.id,
                    order: "asc",
                    type: "assistant",
                    cursor: { id: accepted.id, direction: "next" },
                  })
                  .pipe(
                    Effect.mapError(() => new ToolFailure({ message: `Could not read ${role} result: ${child.id}` })),
                  )
                const last = messages.at(-1)
                if (last?.type !== "assistant" || last.error)
                  return yield* new ToolFailure({ message: `${role} failed: ${child.id}` })
                const answer = SubagentCompletion.truncate(SubagentCompletion.text(last), 8000)
                return {
                  sessionID: child.id,
                  status: "completed" as const,
                  ...(verify
                    ? EfpVerification.verifyWorker(messages, answer, task, child.id, brief, line?.accepted())
                    : { output: answer }),
                }
              }

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              yield* subagents.start(recovery)
              return backgroundResult(child.id)
            }).pipe(
              Effect.map((output) => ({
                output,
                content: output.output,
                metadata: {
                  sessionID: output.sessionID,
                  status: output.status,
                  ...("efpApplied" in output &&
                  typeof output.efpApplied === "string" &&
                  "efpReport" in output &&
                  typeof output.efpReport === "string"
                    ? {
                        efpApplied: output.efpApplied,
                        efpReport: output.efpReport,
                        ...("efpAnchor" in output && typeof output.efpAnchor === "string"
                          ? { efpAnchor: output.efpAnchor }
                          : {}),
                        ...("efpFile" in output && typeof output.efpFile === "string"
                          ? { efpFile: output.efpFile }
                          : {}),
                        efpExpressionOnly: "efpExpressionOnly" in output && output.efpExpressionOnly === true,
                        efpNeedsReview: "efpNeedsReview" in output && output.efpNeedsReview === true,
                      }
                    : {}),
                },
              })),
            ),
        }),
      )
      .pipe(Effect.orDie)

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.tool !== name || !Predicate.isObject(event.input)) return
        if (event.input.model !== "" && event.input.sessionID !== "") return
        const input = { ...event.input }
        if (input.model === "") delete input.model
        if (input.sessionID === "") delete input.sessionID
        event.input = input
      }),
    )

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent)
        if (!selected) return
        const available = (yield* agents.list())
          .filter(
            (agent) =>
              agent.mode !== "primary" &&
              !agent.hidden &&
              Permission.evaluate(name, agent.id, selected.permissions).effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
        const pin = yield* sessions.efpModelPin(event.sessionID)
        if (pin?.autoEffort) {
          if (!pin.workerModelId) {
            // The executor rejects delegation from a worker or when this effort has no worker.
            delete event.tools[name]
            return
          }
          // This request owns a copy. Do not advertise background continuation or a model override in Auto.
          tool.input = {
            type: "object",
            properties: {
              agent: { type: "string", description: "Agent ID" },
              description: { type: "string", description: "Short task label" },
              prompt: { type: "string", description: "Self-contained brief with paths and acceptance criteria" },
            },
            required: ["agent", "description", "prompt"],
            additionalProperties: false,
          }
          tool.description = [
            "Delegate substantial implementation or verification to a fresh assigned worker. Include the exact requirements, units and edge cases. Waits for the worker. Use returned evidence to avoid redundant reads. Check existing changes after interruption. Handle simple replies yourself.",
            ...available.map((agent) => `- ${agent.id}: ${agent.description ?? "Only when explicitly requested."}`),
          ].join("\n")
          return
        }
        if (available.length === 0) return
        tool.description = [
          tool.description,
          ...(pin
            ? ["Manual waits for the subagent and uses the selected model for every role. Omit the model argument."]
            : []),
          "",
          "Available subagents:",
          ...available.map(
            (agent) =>
              `- ${agent.id}: ${agent.description ?? "This subagent should only be called when explicitly requested."}`,
          ),
        ].join("\n")
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}

/** A model a caller named as "providerID/modelID" or "providerID/modelID#variant", checked to be an available chat model. */
export const resolveModelRef = Effect.fn("SubagentTool.resolveModel")(function* (
  models: Model.Interface,
  input: string,
) {
  const ref = yield* Effect.try({
    try: () => Model.Ref.parse(input),
    catch: () =>
      new ToolFailure({
        message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
      }),
  })
  const model = (yield* models.available()).find((model) => model.providerID === ref.providerID && model.id === ref.id)
  if (model === undefined) {
    const other = (yield* models.available(["image", "video", "decision"])).find(
      (model) => model.providerID === ref.providerID && model.id === ref.id,
    )
    return yield* new ToolFailure({
      message: other
        ? `Model "${ref.providerID}/${ref.id}" is ${other.type === "image" ? "an image" : other.type === "video" ? "a video" : "a decision"} model; subagents need a chat model. Use the models tool to find one.`
        : `Model "${ref.providerID}/${ref.id}" is not available. Use the models tool to see what is available.`,
    })
  }
  if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
    return yield* new ToolFailure({
      message:
        model.variants.length === 0
          ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
          : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
    })
  return ref
})
