import {
  WorkflowResearchReceipt,
  WorkflowResearchResponse,
  type WorkflowRoutingProfile,
  type WorkflowRoutingSelection,
} from "@opencode/schema/efp-routing"
import {
  WorkflowRepository,
  WorkflowRun,
  WorkflowRunClarification,
  WorkflowRunEventPage,
} from "@opencode/schema/efp-workflow"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect, Layer, Redacted, Schema } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowRoutes } from "./start-http"
import { ResearchRoles } from "./research-roles"

const webOrigin = "http://127.0.0.1:4176"
const serviceOrigin = "http://127.0.0.1:4318"
const decision = { providerId: "fixture", modelId: "fixture/decision" }
const researcher = { providerId: "fixture", modelId: "fixture/researcher" }
const task = "Research the fixture's configuration."
const summary = { summary: "Fixture result", evidence: [{ sourceId: "fixture.source", excerpt: "Fixture evidence." }] }
const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ receipt: Schema.NullOr(WorkflowResearchReceipt) }))

/** Runs Git only in the test worktree with a fixture identity and hooks disabled. */
function git(root: string, ...args: string[]) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  }
  const child = Bun.spawnSync(
    [
      "git",
      "-C",
      root,
      "-c",
      "user.name=EFP Test",
      "-c",
      "user.email=efp@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=" + join(root, ".efp-no-hooks"),
      ...args,
    ],
    { env },
  )
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
}

/** Creates an isolated real Git worktree, SQLite database and Standard routing snapshot. */
async function fixture(
  use: (options: {
    repoRoot: string
    dbPath: string
    routingProfilePath: string
    webOrigin: string
    researchFixture: boolean
  }) => Promise<void>,
  withStandard = true,
) {
  const root = await mkdtemp(join(tmpdir(), "efp-research-"))
  try {
    git(root, "init", "--template=", "-b", "develop")
    git(root, "commit", "--allow-empty", "-m", "fixture")
    const routingProfilePath = join(root, "profile.json")
    const standard = [
      { role: "decision", model: decision, modelClass: "strong" },
      { role: "researcher", model: researcher, modelClass: "light" },
    ] as const
    const profile: WorkflowRoutingProfile = {
      version: "fixture-v1",
      models: [
        { ...decision, roleClasses: { decision: "strong" }, available: true, reasoningEfforts: [] },
        { ...researcher, roleClasses: { researcher: "light" }, available: true, reasoningEfforts: ["low"] },
      ],
      auto: { low: [standard[1]], standard: withStandard ? standard : [], high: standard },
    }
    await writeFile(routingProfilePath, JSON.stringify(profile))
    await use({ repoRoot: root, dbPath: join(root, "runs.db"), routingProfilePath, webOrigin, researchFixture: true })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

/** Drives the real HTTP router without opening a socket. */
function startRouter(options: Parameters<typeof startWorkflowRoutes>[0]) {
  const routes = startWorkflowRoutes(options)
  return {
    async request(path: string, init?: RequestInit) {
      const headers = new Headers(init?.headers)
      headers.set("host", new URL(serviceOrigin).host)
      const request = new Request(new URL(path, serviceOrigin).href, { ...init, headers })
      return (await routes.handle(request, new URL(request.url).pathname)) ?? new Response(null, { status: 404 })
    },
    stop: routes.dispose,
  }
}

type Router = ReturnType<typeof startRouter>

/** Exercises the normal workflow admission before any research call exists. */
async function admit(router: Router, requestedTask = task) {
  const repo = Schema.decodeUnknownSync(WorkflowRepository)(await (await router.request("/api/efp/repository")).json())
  const response = await router.request("/api/efp/runs", {
    method: "POST",
    headers: { origin: webOrigin, "content-type": "application/json" },
    body: JSON.stringify({
      task: requestedTask,
      repoId: repo.repoId,
      expectedBaseRevision: repo.baseRevision,
      requestId: "run-fixture",
    }),
  })
  expect(response.status).toBe(201)
  return Schema.decodeUnknownSync(WorkflowRun)(await response.json())
}

/** Sends requests through the actual loopback HTTP boundary. */
function research(
  router: Router,
  runId: string,
  method: "GET" | "POST" = "POST",
  origin = webOrigin,
  selection?: WorkflowRoutingSelection,
  liveConnection?: string,
) {
  return router.request("/api/efp/runs/" + runId + "/research", {
    method,
    headers: { "x-efp-client": "workflow", origin, "content-type": "application/json" },
    body:
      method === "POST"
        ? JSON.stringify({ selection, ...(liveConnection && { mode: "live", connectionId: liveConnection }) })
        : undefined,
  })
}

test("runs Low with only Researcher and refuses to replace the saved selection", async () =>
  fixture(async (options) => {
    const calls: string[] = []
    const router = startRouter({
      ...options,
      researchRoles: Layer.succeed(
        ResearchRoles,
        ResearchRoles.of({
          decide: () => Effect.die("Low must skip Decision"),
          research: ({ model }) =>
            Effect.sync(() => {
              calls.push(model.modelId)
              return summary
            }),
        }),
      ),
    })
    try {
      const run = await admit(router)
      const selection = { mode: "auto", effort: "low" } as const
      const started = await research(router, run.runId, "POST", webOrigin, selection)
      expect(started.status).toBe(200)
      const saved = decodeReceipt(await started.json()).receipt
      expect(saved).toMatchObject({
        status: "succeeded",
        decision: "skipped",
        plan: { decision: null, researcher, selection },
      })
      const changed = await research(router, run.runId, "POST", webOrigin, { mode: "auto", effort: "high" })
      expect(changed.status).toBe(409)
      expect(decodeReceipt(await (await research(router, run.runId)).json()).receipt).toEqual(saved)
      expect(calls).toEqual([researcher.modelId])
    } finally {
      await router.stop()
    }
  }))

test("applies the exact Manual model to the saved execution plan", async () =>
  fixture(async (options) => {
    const calls: string[] = []
    const router = startRouter({
      ...options,
      researchRoles: Layer.succeed(
        ResearchRoles,
        ResearchRoles.of({
          decide: ({ model, reasoning }) =>
            Effect.sync(() => {
              expect(reasoning).toBe("low")
              calls.push(model.modelId)
              return { kind: "proceed", brief: "Fixture brief" }
            }),
          research: ({ model, reasoning }) =>
            Effect.sync(() => {
              expect(reasoning).toBe("low")
              calls.push(model.modelId)
              return summary
            }),
        }),
      ),
    })
    try {
      const run = await admit(router)
      const selection = { mode: "manual", model: researcher, reasoning: "low" } as const
      const started = await research(router, run.runId, "POST", webOrigin, selection)
      expect(started.status).toBe(200)
      expect(decodeReceipt(await started.json()).receipt).toMatchObject({
        status: "succeeded",
        plan: { decision: researcher, researcher, selection },
      })
      expect(calls).toEqual([researcher.modelId, researcher.modelId])
    } finally {
      await router.stop()
    }
  }))

test("resumes a live confirmed answer only on its pinned connection and records measured usage", async () =>
  fixture(async (options) => {
    const calls: string[] = []
    const connection = {
      provider: "fixture",
      endpoint: "https://fixture.example/v1/chat/completions",
      key: Redacted.make("test-key"),
    }
    const liveOptions = {
      ...options,
      researchFixture: false,
      researchProvider: connection,
      providerOptions: {
        fetch: async (target: string, init?: RequestInit) => {
          expect(target).toBe(connection.endpoint)
          expect(init?.redirect).toBe("error")
          const input = Schema.decodeUnknownSync(
            Schema.fromJsonString(
              Schema.Struct({
                model: Schema.String,
                messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.String })),
              }),
            ),
          )(init?.body)
          calls.push(input.model)
          const content =
            input.model === decision.modelId
              ? '{"kind":"needs-input","question":"Which case?"}'
              : "Analysis of the confirmed case."
          if (input.model === researcher.modelId)
            expect(input.messages.filter((part) => part.role === "user").map((part) => part.content)).toEqual([
              JSON.stringify({ task, question: "Which case?", answer: "Cancellation" }),
            ])
          return Response.json({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
          })
        },
      },
    }
    const first = startRouter(liveOptions)
    let runId: string
    let advertisedConnection: string
    try {
      const run = await admit(first)
      runId = run.runId
      const staleFixture = await research(first, runId)
      expect(staleFixture.status).toBe(409)
      expect(calls).toEqual([])
      const displayed = Schema.decodeUnknownSync(WorkflowResearchResponse)(
        await (await research(first, runId, "GET")).json(),
      )
      expect(displayed.mode).toBe("live")
      if (!displayed.connectionId) throw Error("Live connection missing")
      advertisedConnection = displayed.connectionId
      const response = await research(first, runId, "POST", webOrigin, undefined, advertisedConnection)
      expect(response.status).toBe(200)
      const receipt = decodeReceipt(await response.json()).receipt
      expect(receipt).toMatchObject({
        mode: "live",
        status: "awaiting-input",
        usage: { decision: { totalTokens: 15 } },
      })
      const confirmation = await first.request("/api/efp/runs/" + runId + "/commands", {
        method: "POST",
        headers: { "x-efp-client": "workflow", origin: webOrigin, "content-type": "application/json" },
        body: JSON.stringify({
          command: "answer-clarification",
          expectedSequence: 4,
          requestId: "live-answer",
          checkpointId: receipt?.checkpointId,
          answer: "Cancellation",
        }),
      })
      expect(confirmation.status).toBe(200)
    } finally {
      await first.stop()
    }

    const wrong = startRouter({
      ...liveOptions,
      researchProvider: { ...connection, endpoint: "https://different.example/v1/chat/completions" },
    })
    try {
      const rejected = await research(wrong, runId, "POST", webOrigin, undefined, advertisedConnection)
      expect(rejected.status).toBe(409)
      const newConfiguration = Schema.decodeUnknownSync(WorkflowResearchResponse)(
        await (await research(wrong, runId, "GET")).json(),
      )
      expect(newConfiguration.connectionId).not.toBe(advertisedConnection)
      expect((await research(wrong, runId, "POST", webOrigin, undefined, newConfiguration.connectionId)).status).toBe(
        409,
      )
      expect(calls).toEqual([decision.modelId])
    } finally {
      await wrong.stop()
    }
    const restored = startRouter({
      ...liveOptions,
      routingProfilePath: undefined,
      researchProvider: { ...connection, key: Redacted.make("rotated-test-key") },
    })
    try {
      const stale = await research(restored, runId, "POST", webOrigin, undefined, advertisedConnection)
      expect(stale.status).toBe(409)
      expect(calls).toEqual([decision.modelId])
      const displayed = Schema.decodeUnknownSync(WorkflowResearchResponse)(
        await (await research(restored, runId, "GET")).json(),
      )
      expect(displayed.connectionId).not.toBe(advertisedConnection)
      const resume = () => research(restored, runId, "POST", webOrigin, undefined, displayed.connectionId)
      const response = await resume()
      expect(response.status).toBe(200)
      const receipt = decodeReceipt(await response.json()).receipt
      expect(receipt).toMatchObject({
        mode: "live",
        status: "succeeded",
        result: { evidence: [] },
        usage: { decision: { totalTokens: 15 }, researcher: { totalTokens: 15 } },
      })
      expect(decodeReceipt(await (await resume()).json()).receipt).toEqual(receipt)
      expect(calls).toEqual([decision.modelId, researcher.modelId])
      const report = await restored.request("/api/efp/runs/" + runId + "/report", {
        headers: { "x-efp-client": "workflow" },
      })
      expect(report.status).toBe(200)
      expect(await report.json()).toMatchObject({
        usage: { knownTokens: 30, measuredAttempts: 2, totalAttempts: 2 },
        roles: [
          { role: "decision", attempts: 1, knownTokens: 15 },
          { role: "researcher", attempts: 1, knownTokens: 15 },
        ],
      })
    } finally {
      await restored.stop()
    }
  }))

test("pins each Standard role, runs each once, and replays its receipt after restart", async () =>
  fixture(async (options) => {
    const calls: string[] = []
    const roles = Layer.succeed(
      ResearchRoles,
      ResearchRoles.of({
        decide: ({ model, task: received }) =>
          Effect.sync(() => {
            expect(model).toEqual(decision)
            expect(received).toBe(task)
            calls.push("decision")
            return { kind: "proceed", brief: "Bounded fixture brief" }
          }),
        research: ({ model, brief }) =>
          Effect.sync(() => {
            expect(model).toEqual(researcher)
            expect(brief).toBe("Bounded fixture brief")
            calls.push("researcher")
            return summary
          }),
      }),
    )
    const first = startRouter({ ...options, researchRoles: roles })
    let runId: string
    let report: typeof WorkflowResearchReceipt.Type | null
    try {
      const run = await admit(first)
      runId = run.runId
      expect((await research(first, runId, "POST", "https://not-workflow.example")).status).toBe(403)
      expect(decodeReceipt(await (await research(first, runId, "GET")).json()).receipt).toBeNull()
      git(options.repoRoot, "commit", "--allow-empty", "-m", "moves HEAD")
      const stale = await research(first, runId)
      expect(stale.status).toBe(409)
      const conflict = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String, currentRevision: Schema.String }))(
        await stale.json(),
      )
      expect(conflict).toMatchObject({ code: "revision-changed", currentRevision: expect.any(String) })
      expect(conflict.currentRevision).not.toBe(run.baseRevision)
      expect(calls).toEqual([])
      expect(decodeReceipt(await (await research(first, runId, "GET")).json()).receipt).toBeNull()
      git(options.repoRoot, "switch", "--detach", run.baseRevision)
      const a = await research(first, runId)
      expect(a.status).toBe(200)
      report = decodeReceipt(await a.json()).receipt
      expect(report).toMatchObject({
        runId,
        baseRevision: run.baseRevision,
        mode: "fixture",
        status: "succeeded",
        result: summary,
        decision: "succeeded",
        researcher: "succeeded",
        plan: { profileVersion: "fixture-v1", decision, researcher },
      })
      expect(JSON.stringify(report)).not.toContain("Bounded fixture brief")
      git(options.repoRoot, "switch", "develop")
    } finally {
      await first.stop()
    }

    const second = startRouter({ ...options, routingProfilePath: undefined, researchRoles: roles })
    try {
      expect(decodeReceipt(await (await research(second, runId, "GET")).json()).receipt).toEqual(report)
      expect(decodeReceipt(await (await research(second, runId)).json()).receipt).toEqual(report)
      expect(calls).toEqual(["decision", "researcher"])
    } finally {
      await second.stop()
    }
  }))

test("a question or malformed Decision output stops before Researcher", async () => {
  for (const [output, expected] of [
    [
      { kind: "needs-input", question: "Which fixture?" },
      { status: "awaiting-input", question: "Which fixture?" },
    ],
    [
      { kind: "proceed", brief: 42 },
      { status: "failed", failure: "invalid-role-response" },
    ],
  ] as const) {
    await fixture(async (options) => {
      let calls = 0
      const roles = Layer.succeed(
        ResearchRoles,
        ResearchRoles.of({
          decide: () => Effect.succeed(output),
          research: () =>
            Effect.sync(() => {
              calls++
              return summary
            }),
        }),
      )
      const server = startRouter({ ...options, researchRoles: roles })
      try {
        const run = await admit(server)
        const response = await research(server, run.runId)
        expect(response.status).toBe(200)
        expect(decodeReceipt(await response.json()).receipt).toMatchObject({ ...expected, researcher: "skipped" })
        expect(calls).toBe(0)
      } finally {
        await server.stop()
      }
    })
  }
})

test("missing Standard does not use a High assignment", async () =>
  fixture(async (options) => {
    let calls = 0
    const roles = Layer.succeed(
      ResearchRoles,
      ResearchRoles.of({
        decide: () =>
          Effect.sync(() => {
            calls++
            return { kind: "proceed", brief: "Fixture" }
          }),
        research: () =>
          Effect.sync(() => {
            calls++
            return summary
          }),
      }),
    )
    const server = startRouter({ ...options, researchRoles: roles })
    try {
      const run = await admit(server)
      expect((await research(server, run.runId)).status).toBe(409)
      expect(decodeReceipt(await (await research(server, run.runId, "GET")).json()).receipt).toBeNull()
      expect(calls).toBe(0)
    } finally {
      await server.stop()
    }
  }, false))

test("concurrent retry sees the running receipt and cancellation never starts Researcher", async () =>
  fixture(async (options) => {
    const entered = Promise.withResolvers<void>()
    let calls = 0
    const roles = Layer.succeed(
      ResearchRoles,
      ResearchRoles.of({
        decide: () =>
          Effect.sync(() => {
            calls++
            entered.resolve()
          }).pipe(Effect.andThen(Effect.never)),
        research: () =>
          Effect.sync(() => {
            calls++
            return summary
          }),
      }),
    )
    const router = startRouter({ ...options, researchRoles: roles })
    const cancel = new AbortController()
    try {
      const run = await admit(router)
      const route = "/api/efp/runs/" + run.runId + "/research"
      const first = router
        .request(route, {
          method: "POST",
          headers: { "x-efp-client": "workflow", origin: webOrigin, "content-type": "application/json" },
          body: "{}",
          signal: cancel.signal,
        })
        .catch(() => undefined)
      await entered.promise
      const concurrent = await research(router, run.runId)
      expect(decodeReceipt(await concurrent.json()).receipt).toMatchObject({
        status: "running",
        decision: "running",
        researcher: "pending",
      })
      cancel.abort()
      await first
      const retry = await research(router, run.runId)
      expect(decodeReceipt(await retry.json()).receipt).toMatchObject({
        status: "interrupted",
        decision: "failed",
        researcher: "skipped",
        failure: "interrupted",
      })
      expect(calls).toBe(1)
    } finally {
      cancel.abort()
      await router.stop()
    }
  }))

test("the built-in fixture is opt-in and its default output satisfies the research schema", async () =>
  fixture(async (options) => {
    const disabled = startRouter({ ...options, researchFixture: false })
    let runId: string
    try {
      const run = await admit(disabled)
      runId = run.runId
      expect((await research(disabled, runId)).status).toBe(503)
      expect(decodeReceipt(await (await research(disabled, runId, "GET")).json()).receipt).toBeNull()
    } finally {
      await disabled.stop()
    }

    const enabled = startRouter(options)
    try {
      const response = await research(enabled, runId)
      expect(response.status).toBe(200)
      expect(decodeReceipt(await response.json()).receipt).toMatchObject({
        mode: "fixture",
        status: "succeeded",
        result: { evidence: [{ sourceId: "fixture.research-example" }] },
      })
    } finally {
      await enabled.stop()
    }
  }))

test("the built-in Decision asks for an absent topic and bounds a long brief", async () => {
  for (const [request, expected] of [
    ["Проведи ресерч", { status: "awaiting-input", researcher: "skipped" }],
    ["Research " + "fixture material ".repeat(310).trimEnd(), { status: "succeeded", researcher: "succeeded" }],
  ] as const) {
    await fixture(async (options) => {
      const router = startRouter(options)
      try {
        const run = await admit(router, request)
        const response = await research(router, run.runId)
        expect(response.status).toBe(200)
        expect(decodeReceipt(await response.json()).receipt).toMatchObject(expected)
      } finally {
        await router.stop()
      }
    })
  }
})

test("stopping then resuming the Workflow does not revive its former research attempt", async () =>
  fixture(async (options) => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let researcherCalls = 0
    const roles = Layer.succeed(
      ResearchRoles,
      ResearchRoles.of({
        decide: () =>
          Effect.promise(async () => {
            entered.resolve()
            await release.promise
            return { kind: "proceed", brief: "Fixture" }
          }),
        research: () =>
          Effect.sync(() => {
            researcherCalls++
            return summary
          }),
      }),
    )
    const router = startRouter({ ...options, researchRoles: roles })
    try {
      const run = await admit(router)
      const pending = research(router, run.runId)
      await entered.promise
      const control = (command: string, expectedSequence: number) =>
        router.request("/api/efp/runs/" + run.runId + "/commands", {
          method: "POST",
          headers: { "x-efp-client": "workflow", origin: webOrigin, "content-type": "application/json" },
          body: JSON.stringify({ command, expectedSequence, requestId: "fixture-" + command }),
        })
      expect((await control("stop", 2)).status).toBe(200)
      expect((await control("resume", 4)).status).toBe(200)
      release.resolve()
      expect(decodeReceipt(await (await pending).json()).receipt).toMatchObject({
        status: "interrupted",
        failure: "run-stopped",
        researcher: "skipped",
      })
      expect(researcherCalls).toBe(0)
    } finally {
      release.resolve()
      await router.stop()
    }
  }))

test("restarts and resumes only Researcher with the saved answer and model", async () =>
  fixture(async (options) => {
    let decisions = 0
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const inputs: unknown[] = []
    const roles = Layer.succeed(
      ResearchRoles,
      ResearchRoles.of({
        decide: () =>
          Effect.sync(() => {
            decisions++
            return { kind: "needs-input", question: "Which test case?" }
          }),
        research: (input) =>
          Effect.promise(async () => {
            inputs.push(input)
            entered.resolve()
            await release.promise
            return summary
          }),
      }),
    )
    const first = startRouter({ ...options, researchRoles: roles })
    let runId: string
    let baseRevision: string
    let checkpointId: string | undefined
    try {
      const run = await admit(first)
      runId = run.runId
      baseRevision = run.baseRevision
      const waiting = decodeReceipt(await (await research(first, runId)).json()).receipt
      expect(waiting).toMatchObject({ status: "awaiting-input", researcher: "skipped" })
      checkpointId = waiting?.checkpointId
      expect(checkpointId).toBeString()
      const current = Schema.decodeUnknownSync(WorkflowRunClarification)(
        await (
          await first.request("/api/efp/runs/" + runId + "/clarification", { headers: { "x-efp-client": "workflow" } })
        ).json(),
      )
      expect(current).toMatchObject({
        status: "awaiting-input",
        asOfSequence: 4,
        checkpoint: { checkpointId, question: "Which test case?", answer: null },
      })
      expect(decodeReceipt(await (await research(first, runId)).json()).receipt).toEqual(waiting)
      expect(inputs).toEqual([])
    } finally {
      await first.stop()
    }

    const second = startRouter({ ...options, routingProfilePath: undefined, researchRoles: roles })
    const answer = "Add the cancellation case."
    try {
      const control = await second.request("/api/efp/runs/" + runId + "/commands", {
        method: "POST",
        headers: { "x-efp-client": "workflow", origin: webOrigin, "content-type": "application/json" },
        body: JSON.stringify({
          command: "answer-clarification",
          expectedSequence: 4,
          requestId: "fixture-answer",
          checkpointId,
          answer,
        }),
      })
      expect(control.status).toBe(200)
      const code = await second.request("/api/efp/runs/" + runId + "/code-execution", {
        method: "POST",
        headers: { "x-efp-client": "workflow", origin: webOrigin, "content-type": "application/json" },
        body: "{}",
      })
      expect(await code.json()).toMatchObject({ status: "failed", failure: "unsupported-task" })
      expect(inputs).toEqual([])
      git(options.repoRoot, "commit", "--allow-empty", "-m", "moves HEAD before resume")
      const stale = await research(second, runId)
      expect(stale.status).toBe(409)
      expect(await stale.json()).toMatchObject({ code: "revision-changed" })
      expect(decodeReceipt(await (await research(second, runId, "GET")).json()).receipt).toMatchObject({
        status: "awaiting-input",
        checkpointId,
      })
      expect(decisions).toBe(1)
      expect(inputs).toEqual([])
      git(options.repoRoot, "switch", "--detach", baseRevision)
      const active = research(second, runId)
      await entered.promise
      expect(decodeReceipt(await (await research(second, runId)).json()).receipt).toMatchObject({
        status: "running",
        researcher: "running",
        checkpointId,
      })
      release.resolve()
      const final = decodeReceipt(await (await active).json()).receipt
      expect(final).toMatchObject({
        runId,
        status: "succeeded",
        researcher: "succeeded",
        checkpointId,
        plan: { profileVersion: "fixture-v1", decision, researcher },
        result: summary,
      })
      expect(JSON.stringify(final)).not.toContain(answer)
      expect(decodeReceipt(await (await research(second, runId)).json()).receipt).toEqual(final)
      expect(decisions).toBe(1)
      expect(inputs).toEqual([
        { model: researcher, brief: JSON.stringify({ task, question: "Which test case?", answer }) },
      ])

      const getPage = async (after: number) => {
        const response = await second.request("/api/efp/runs/" + runId + "/events?limit=4&after=" + after, {
          headers: { "x-efp-client": "workflow" },
        })
        expect(response.status).toBe(200)
        return Schema.decodeUnknownSync(WorkflowRunEventPage, { onExcessProperty: "error" })(await response.json())
      }
      const initial = await getPage(0)
      expect(initial.nextAfter).toBe(4)
      const later = await getPage(4)
      expect(later.nextAfter).toBeNull()
      const events = [...initial.items, ...later.items]
      expect(events.map((event) => [event.sequence, event.type, event.agent])).toEqual([
        [1, "run.accepted", undefined],
        [2, "agent.step.changed", { ...decision, role: "decision", status: "started" }],
        [3, "run.clarification.requested", undefined],
        [4, "agent.step.changed", { ...decision, role: "decision", status: "succeeded" }],
        [5, "run.clarification.answered", undefined],
        [6, "agent.step.changed", { ...researcher, role: "researcher", status: "started" }],
        [7, "agent.step.changed", { ...researcher, role: "researcher", status: "succeeded" }],
      ])
      for (const privateText of [task, "Which test case?", answer, summary.summary])
        expect(JSON.stringify(events)).not.toContain(privateText)
    } finally {
      release.resolve()
      await second.stop()
    }
  }))

test("a stopped Workflow interrupts an in-flight Researcher and retains the terminal receipt", async () =>
  fixture(async (options) => {
    const entered = Promise.withResolvers<void>()
    let cancelled = false
    const roles = Layer.succeed(
      ResearchRoles,
      ResearchRoles.of({
        decide: () => Effect.succeed({ kind: "proceed", brief: "Fixture" }),
        research: () =>
          Effect.sync(() => entered.resolve()).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                cancelled = true
              }),
            ),
          ),
      }),
    )
    const router = startRouter({ ...options, researchRoles: roles })
    try {
      const run = await admit(router)
      const pending = research(router, run.runId)
      await entered.promise
      const stopped = await router.request("/api/efp/runs/" + run.runId + "/commands", {
        method: "POST",
        headers: { "x-efp-client": "workflow", origin: webOrigin, "content-type": "application/json" },
        body: JSON.stringify({ command: "stop", expectedSequence: 4, requestId: "stop-working-researcher" }),
      })
      expect(stopped.status).toBe(200)
      const receipt = decodeReceipt(await (await pending).json()).receipt
      expect(cancelled).toBe(true)
      expect(receipt).toMatchObject({
        status: "interrupted",
        decision: "succeeded",
        researcher: "failed",
        failure: "run-stopped",
      })
      expect(decodeReceipt(await (await research(router, run.runId)).json()).receipt).toEqual(receipt)
    } finally {
      await router.stop()
    }
  }))

test("recovery appends exactly one interruption event for an expired research claim", async () =>
  fixture(async (options) => {
    const entered = Promise.withResolvers<void>()
    const roles = Layer.succeed(
      ResearchRoles,
      ResearchRoles.of({
        decide: () => Effect.sync(() => entered.resolve()).pipe(Effect.andThen(Effect.never)),
        research: () => Effect.succeed(summary),
      }),
    )
    const router = startRouter({ ...options, researchRoles: roles })
    try {
      const run = await admit(router)
      const pending = research(router, run.runId)
      await entered.promise
      // Simulate the timestamp left by a process that disappeared without its cancellation finalizer.
      using db = new Database(options.dbPath, { create: false })
      db.query("UPDATE efp_research_runs_v1 SET json = json_set(json, '$.startedAt', 1) WHERE run_id = ?").run(
        run.runId,
      )

      const history = async () =>
        Schema.decodeUnknownSync(WorkflowRunEventPage)(
          await (
            await router.request("/api/efp/runs/" + run.runId + "/events", { headers: { "x-efp-client": "workflow" } })
          ).json(),
        )
      const recorded = await history()
      expect(recorded.items.map((event) => event.agent?.status)).toEqual([undefined, "started", "interrupted"])
      const receipt = decodeReceipt(await (await pending).json()).receipt
      expect(receipt).toMatchObject({ status: "interrupted", failure: "interrupted" })
      expect(await history()).toEqual(recorded)
    } finally {
      await router.stop()
    }
  }))
