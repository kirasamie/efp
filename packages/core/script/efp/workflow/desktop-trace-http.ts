import { EfpWorkflowTraceCommand, type EfpWorkflowTraceBinding } from "@opencode/schema/efp-session-trace"
import { WorkflowRunId, type WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect, Schema } from "effect"
import { DesktopTraceSource } from "./desktop-trace-source"
import { isJsonRequest, isWorkflowClient, localHeaders, readJsonBody } from "./http-response"
import { RunService, startFailure } from "./run-service"
import { RunStore } from "./run-store"

const decodeRunId = Schema.decodeUnknownEffect(WorkflowRunId)
const decodeCommand = Schema.decodeUnknownEffect(EfpWorkflowTraceCommand, { onExcessProperty: "error" })
const invalidInput = { code: "invalid-input" } as const
/** Reads stored trace data or performs one explicit authenticated scan. */
export function desktopTraceHttp(
  request: Request,
  rawId: string,
  webOrigin: string,
): Effect.Effect<Response, WorkflowFailure, RunStore | RunService | DesktopTraceSource> {
  if (request.method !== "GET" && request.method !== "POST")
    return Effect.succeed(new Response(null, { status: 405, headers: { ...localHeaders, Allow: "GET, POST" } }))
  const origin = request.headers.get("origin")
  if (!isWorkflowClient(request) || ((request.method === "POST" || origin !== null) && origin !== webOrigin))
    return Effect.fail({ code: "invalid-origin" })
  if (new URL(request.url).searchParams.size || (request.method === "POST" && !isJsonRequest(request)))
    return Effect.fail(invalidInput)

  return Effect.gen(function* () {
    const runId = yield* decodeRunId(rawId).pipe(Effect.mapError(() => invalidInput))
    const runs = yield* RunService
    const store = yield* RunStore
    const source = yield* DesktopTraceSource
    const run = yield* runs.get(runId).pipe(Effect.mapError(startFailure))
    const saved = yield* store.desktopTrace.snapshot(runId).pipe(Effect.mapError(startFailure))
    if (request.method === "GET") return Response.json(saved, { headers: localHeaders })

    const command = yield* readJsonBody(request).pipe(
      Effect.flatMap((body) => decodeCommand(body).pipe(Effect.mapError(() => invalidInput))),
    )
    if (command.action === "bind" && saved.binding) {
      if (saved.binding.sessionId === command.sessionId && saved.binding.messageId === command.messageId)
        return Response.json(saved, { headers: localHeaders })
      if (saved.binding.status !== "awaiting-message")
        return yield* Effect.fail({ code: "request-conflict" } satisfies WorkflowFailure)
    }
    const binding: EfpWorkflowTraceBinding | null =
      command.action === "bind"
        ? { sessionId: command.sessionId, messageId: command.messageId, through: null, status: "awaiting-message" }
        : saved.binding
    if (!binding) return yield* Effect.fail({ code: "invalid-transition" } satisfies WorkflowFailure)
    if (binding.status === "closed") return Response.json(saved, { headers: localHeaders })

    const page = yield* source
      .read({
        sessionId: binding.sessionId,
        after: binding.through,
        repoId: run.repoId,
        revision: run.baseRevision,
      })
      .pipe(Effect.mapError((error): WorkflowFailure => ({ code: error.code })))
    const result = yield* store.desktopTrace
      .save(runId, saved.binding, binding, page)
      .pipe(Effect.mapError(startFailure))
    if (result.scopeMismatch) return yield* Effect.fail({ code: "trace-scope-mismatch" } satisfies WorkflowFailure)
    if (result.conflict) return yield* Effect.fail({ code: "request-conflict" } satisfies WorkflowFailure)
    return Response.json(result.snapshot, { headers: localHeaders })
  })
}
