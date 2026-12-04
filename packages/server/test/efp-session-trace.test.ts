import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { EfpSessionTracePage } from "@opencode/schema/efp-session-trace"
import { Session } from "@opencode/schema/session"
import { Shell } from "@opencode/schema/shell"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Context, Effect, Schema } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const Created = Schema.Struct({ data: Schema.Struct({ id: Session.ID }) })
const decodePage = Schema.decodeUnknownSync(EfpSessionTracePage)

it.live("advances the embedded EFP trace over omitted events without sending their payloads", () =>
  Effect.gen(function* () {
    const { handler, context } = yield* ServerFetch.makeWithContext({
      app: { version: "test" },
      database: { path: ":memory:" },
      events: { persist: true },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const privateText = "synthetic-efp-private-payload"
    const created = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: privateText }),
        }),
      ),
    )
    expect(created.status).toBe(200)
    const { id } = Schema.decodeUnknownSync(Created)(yield* Effect.promise(() => created.json())).data
    const bus = Context.get(context, Bus.Service)
    yield* bus.publish(SessionEvent.Renamed, { sessionID: id, title: privateText + "-rename" })
    yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
    yield* bus.publish(SessionEvent.Renamed, { sessionID: id, title: privateText + "-tail" })

    const trace = (sessionID: string, query: string) =>
      Effect.promise(() =>
        handler(new Request(`http://opencode.local/api/experimental/session/${sessionID}/efp-trace?${query}`)),
      )
    const requestPage = (query: string) =>
      Effect.gen(function* () {
        const response = yield* trace(id, query)
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store")
        const text = yield* Effect.promise(() => response.text())
        expect(text).not.toContain(privateText)
        return decodePage(JSON.parse(text))
      })

    expect(yield* requestPage("limit=1")).toEqual({ events: [], through: 0, more: true })
    expect(yield* requestPage("limit=1&after=0")).toEqual({ events: [], through: 1, more: true })
    const visible = yield* requestPage("limit=1&after=1")
    expect(visible).toEqual({
      events: [{ kind: "execution.succeeded", sequence: 2, occurredAt: expect.any(Number) }],
      through: 2,
      more: true,
    })
    expect(yield* requestPage("limit=1&after=2")).toEqual({ events: [], through: 3, more: false })
    expect(yield* requestPage("limit=1&after=3")).toEqual({ events: [], through: 3, more: false })

    const shell = {
      id: Shell.ID.create(),
      status: "running" as const,
      command: "bun test " + privateText,
      cwd: privateText,
      shell: privateText,
      file: privateText,
      metadata: { credential: privateText },
      time: { started: 1 },
    }
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID: id,
      assistantMessageID,
      id: "call_fixture",
      name: "read",
    })
    yield* bus.publish(SessionEvent.Tool.Failed, {
      sessionID: id,
      assistantMessageID,
      id: "call_fixture",
      executed: true,
      error: { type: "fixture", message: privateText },
    })
    yield* bus.publish(SessionEvent.Shell.Started, { sessionID: id, shell })
    yield* bus.publish(SessionEvent.Shell.Ended, {
      sessionID: id,
      shell: { ...shell, status: "exited", exit: 2 },
      output: { output: privateText, cursor: 1, size: 1, truncated: false },
    })
    const operations = yield* requestPage("after=3")
    expect(operations.events).toEqual([
      {
        sequence: 4,
        occurredAt: expect.any(Number),
        kind: "tool.started",
        operationId: "call_fixture",
        toolName: "read",
        messageId: assistantMessageID,
      },
      {
        sequence: 5,
        occurredAt: expect.any(Number),
        kind: "tool.failed",
        operationId: "call_fixture",
        messageId: assistantMessageID,
      },
      { sequence: 6, occurredAt: expect.any(Number), kind: "process.started", operationId: shell.id, category: "test" },
      {
        sequence: 7,
        occurredAt: expect.any(Number),
        kind: "process.failed",
        operationId: shell.id,
        category: "test",
        exitCode: 2,
      },
    ])

    expect((yield* trace(id, "limit=101")).status).toBe(400)
    expect((yield* trace(id, "limit=0")).status).toBe(400)
    expect((yield* trace(Session.ID.create(), "limit=1")).status).toBe(404)
  }).pipe(Effect.scoped),
)
