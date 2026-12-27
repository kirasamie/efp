import { expect, spyOn, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { batchDraft, codeSteps, codeView, repairReason, transitionRepair, usageParts } from "../ui/code-execution-machine"
import { retryTask, CodeExecutionClient, codeExecutionHttpLayer, type CodeExecution } from "./code-execution-client"

const runId = "e57c752e-e312-436b-a0f3-12ad35d9d2f0"

const requestUrl = `/api/efp/runs/${runId}/code-execution`

test("reads without starting, then sends one explicit start request and decodes the receipt", async () => {
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async (_request: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (init?.method === "GET") return Response.json({ status: "pending", changedPaths: [] })

      return Response.json({ status: "succeeded", changedPaths: ["src/view.tsx"], branch: "feature/run", worktree: "/repo/worktree", check: "passed" })
    },
    { preconnect: globalThis.fetch.preconnect },
  ))

  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* CodeExecutionClient
        const pending = yield* client.read(runId)
        const completed = yield* client.start(runId)

        return { pending, completed }
      }).pipe(Effect.provide(codeExecutionHttpLayer)),
    )

    expect(result.pending.status).toBe("pending")
    expect(result.completed).toEqual({
      status: "succeeded",
      changedPaths: ["src/view.tsx"],
      branch: "feature/run",
      worktree: "/repo/worktree",
      check: "passed",
    })
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      [requestUrl, "GET", undefined],
      [requestUrl, "POST", "{}"],
    ])
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("X-EFP-Client")).toBe("workflow")
  } finally {
    fetchMock.mockRestore()
  }
})

test("rejects malformed run identifiers without sending a network request", async () => {
  const fetchMock = spyOn(globalThis, "fetch")

  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* CodeExecutionClient

        return yield* client.start("../unexpected").pipe(Effect.flip)
      }).pipe(Effect.provide(codeExecutionHttpLayer)),
    )

    expect(result.code).toBe("run-not-found")
    expect(fetchMock).not.toHaveBeenCalled()
  } finally {
    fetchMock.mockRestore()
  }
})

test("starts configured checks explicitly and decodes recorded command outcomes", async () => {
  const receipt: CodeExecution = {
    status: "succeeded", changedPaths: ["src/view.tsx"], verificationConfigured: true,
    verification: { status: "failed", failure: "test-failed", commands: [
      { label: "Typecheck", status: "failed", exitCode: 1, output: "Type error" },
    ] },
  }

  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async () => Response.json(receipt), { preconnect: globalThis.fetch.preconnect },
  ))

  try {
    const result = await Effect.runPromise(Effect.flatMap(CodeExecutionClient, (client) => client.test(runId))
      .pipe(Effect.provide(codeExecutionHttpLayer)))

    expect(result).toEqual(receipt)
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"action":"test"}')
  } finally {
    fetchMock.mockRestore()
  }
})

test("interrupts a pending receipt read when the runtime disposes its request", async () => {
  const started = Promise.withResolvers<AbortSignal>()

  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async (_request: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const signal = init?.signal

      if (!signal) throw new Error("Missing abort signal")
      started.resolve(signal)

      return new Promise<Response>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      )
    },
    { preconnect: globalThis.fetch.preconnect },
  ))

  try {
    const request = Effect.flatMap(CodeExecutionClient, (client) => client.read(runId))
    const fiber = Effect.runFork(request.pipe(Effect.provide(codeExecutionHttpLayer)))
    const signal = await started.promise
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(signal.aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally {
    fetchMock.mockRestore()
  }
})

test("retry keeps an actionable clarification and carries the saved review within the request limit", () => {
  const task = retryTask("уточни", "Обнови тему", "исправь контраст")
  expect(task.startsWith("Обнови тему")).toBe(true)
  expect(task).toContain("уточни")
  expect(task).toContain("исправь контраст")
  expect(retryTask("a".repeat(8000), "Fix it", "test it")).toContain("test it")
  expect(retryTask("a".repeat(8000), undefined, "test it")).toHaveLength(8000)
})


test("starts an automatic or explicit batch without mixing paths into model choices; replacements stay separate", async () => {
  const batch = { edit: ["src/a.ts"], create: ["src/b.ts"] }
  const automatic = { edit: [], create: [] }

  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async () => Response.json({ status: "running", changedPaths: [] }), { preconnect: globalThis.fetch.preconnect },
  ))

  try {
    await Effect.runPromise(Effect.gen(function* () {
      const client = yield* CodeExecutionClient
      yield* client.start(runId, { batch: automatic })
      yield* client.start(runId, { batch, developer: "model-a", effort: "high" })
      yield* client.start(runId, { replacement: "model-b" })
      yield* client.start(runId, { effort: "low" })
    }).pipe(Effect.provide(codeExecutionHttpLayer)))
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
      [requestUrl, "POST", { action: "start", batch: automatic }],
      [requestUrl, "POST", { action: "start", models: { developer: "model-a" }, effort: "high", batch }],
      [requestUrl, "POST", { action: "replace", model: "model-b" }],
      [requestUrl, "POST", { action: "start", models: {}, effort: "low" }],
    ])
  } finally {
    fetchMock.mockRestore()
  }
})

test("reads four independent developer sessions and rejects malformed batch evidence", async () => {
  const paths = ["a.ts", "b.ts", "c.ts", "d.ts"]
  const usage = { knownTokens: 110, inputTokens: 80, cachedTokens: 50, outputTokens: 30, cost: 0.02, currency: "USD" }

  const sessions = (["decision", "developer", "developer", "developer", "developer", "reviewer"] as const).map((role, i) => ({
    role, sessionId: "ses_" + i, messageIds: ["msg_q" + i], stepIds: ["msg_a" + i],
    ...(role === "developer" ? { workerIndex: i - 1, ...usage } : undefined),
  }))

  const receipt: CodeExecution = {
    status: "succeeded", completedSteps: 7, changedPaths: paths, sessions,
    batch: { edit: paths, create: [] },
    subtasks: paths.map((path, workerIndex) => ({ workerIndex, goal: "Update module", paths: [path] })),
    roleProviders: { decision: "one", developer: "two", reviewer: "three" },
    usage, phaseUsage: { editing: usage }, audit: { status: "accepted", ...usage },
  }

  const subtasks = receipt.subtasks ?? []

  const malformed = [
    { sessions: [{ ...sessions[0], workerIndex: 0 }] },
    { sessions: [{ ...sessions[1], workerIndex: 4 }] },
    { sessions: [...sessions, sessions[1]] },
    { subtasks: [subtasks[0], subtasks[0]] },
    { completedSteps: 8 },
    { subtasks: [] },
    { subtasks: [{ ...subtasks[0], paths }], completedSteps: 4 },
    { usage: { ...usage, currency: "not-an-id" } },
    { batch: { edit: ["a.ts"], create: ["A.ts"] } },
    { completedSteps: 5, subtasks: undefined, batch: undefined, sessions: undefined },
    { sessions: [sessions[1], { ...sessions[2], workerIndex: 0 }] },
    { sessions: [sessions[1], sessions[1]] },
    { batch: { edit: paths, create: Array.from({ length: 9 }, (_, i) => i + ".ts") } },
  ]

  const responses = [receipt, ...malformed.map((patch) => ({ ...receipt, ...patch }))]

  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async () => Response.json(responses.shift()), { preconnect: globalThis.fetch.preconnect },
  ))

  try {
    await Effect.runPromise(Effect.gen(function* () {
      const client = yield* CodeExecutionClient
      expect(yield* client.read(runId)).toEqual(receipt)

      for (const _ of malformed) expect((yield* client.read(runId).pipe(Effect.flip)).code).toBe("invalid-response")
    }).pipe(Effect.provide(codeExecutionHttpLayer)))
  } finally {
    fetchMock.mockRestore()
  }
})

test("disabled batch discards the draft, blank paths select Auto and 12 paths share one budget", () => {
  const edit = Array.from({ length: 11 }, (_, i) => "source " + i + ".ts").join("\r\n")
  expect(batchDraft({ enabled: false, edit, create: "file.ts" }).batch).toBeUndefined()
  expect(batchDraft({ enabled: true, edit: "\n ", create: "" }).batch).toEqual({ edit: [], create: [] })
  const exact = batchDraft({ enabled: true, edit, create: " new/file.ts \n" })
  expect(exact.count).toBe(12)
  expect(exact.batch?.create).toEqual(["new/file.ts"])
  expect(exact.batch?.edit[0]).toBe("source 0.ts")
  expect(exact.error).toBeUndefined()
  expect(batchDraft({ enabled: true, edit, create: "a.ts\nb.ts" }).error).toBeTruthy()
  expect(batchDraft({ enabled: true, edit: "same.ts", create: "same.ts" }).error).toBeTruthy()
  expect(batchDraft({ enabled: true, edit: "src/Name.ts", create: "src/name.ts" }).error).toBeTruthy()
})

test("progress uses the actual plan, supports pausing after step four and preserves legacy totals", () => {
  const receipt: CodeExecution = { status: "running", profile: "opencode-v2", phase: "editing", changedPaths: [], completedSteps: 4 }
  expect(codeSteps(receipt)).toBe(4)
  expect(codeView({ type: "ready", receipt }).showPause).toBe(false)
  const batch = { edit: [], create: [] }
  expect(codeSteps({ ...receipt, batch })).toBeUndefined()
  const subtasks = [0, 1, 2, 3].map((workerIndex) => ({ workerIndex, goal: "test", paths: [workerIndex + ".ts"] }))
  const multi = { ...receipt, batch, subtasks }
  expect(codeSteps(multi)).toBe(7)
  expect(codeView({ type: "ready", receipt: multi }).showPause).toBe(true)
  expect(codeView({ type: "ready", receipt: { ...multi, completedSteps: 7 } }).showPause).toBe(false)
})

test("cached tokens are already part of input and missing measurements stay unknown", () => {
  expect(usageParts({ inputTokens: 80, cachedTokens: 50, outputTokens: 30 })).toMatchObject({ uncached: 30, total: 110 })
  expect(usageParts({ inputTokens: 0, cachedTokens: 0, outputTokens: 0 })).toMatchObject({ uncached: 0, total: 0 })
  expect(usageParts({ inputTokens: 80 }).uncached).toBeUndefined()
  expect(usageParts({ knownTokens: null }).total).toBeUndefined()
  expect(usageParts({ inputTokens: 8, cachedTokens: 9 }).uncached).toBeUndefined()
})

test("only first standard attempts with explicit files and an automated rejection offer repair", () => {
  const parent: CodeExecution = {
    status: "failed", failure: "review-rejected", changedPaths: [], effort: "standard",
    batch: { edit: ["src/view.ts"], create: [] }, reviewFeedback: "Update", taskId: runId, attemptId: runId,
    models: { developer: "dev", reviewer: "review", decision: "decision" },
  }

  expect(repairReason(parent)).toBe("review")
  expect(repairReason({ ...parent, reviewFeedback: undefined })).toBeUndefined()
  expect(repairReason({ ...parent, retryAllowed: false })).toBeUndefined()
  expect(repairReason(parent, "original-run")).toBeUndefined()
  expect(repairReason({ ...parent, repair: { reason: "test", comment: "retry" } })).toBeUndefined()
  expect(repairReason({ ...parent, effort: "high" })).toBeUndefined()
  expect(repairReason({ ...parent, effort: undefined })).toBeUndefined()
  expect(repairReason({ ...parent, batch: { edit: [], create: [] } })).toBeUndefined()
  expect(repairReason({ ...parent, batch: undefined })).toBeUndefined()
  expect(repairReason({ ...parent, failure: "execution-timeout" })).toBeUndefined()

  const reviewed: CodeExecution = { ...parent, status: "succeeded", failure: undefined,
    review: "accepted", diff: "patch", verification: { status: "passed", commands: [] },
    audit: { status: "rejected", comment: "Update" } }

  expect(repairReason(reviewed)).toBe("audit")
  expect(repairReason({ ...reviewed, audit: { status: "rejected" } })).toBeUndefined()
  expect(repairReason({ ...reviewed, humanReview: { decision: "request-changes", decidedAt: 1 } })).toBeUndefined()

  const verified: CodeExecution = { ...reviewed, audit: undefined,
    verification: { status: "failed", failure: "test-failed", commands: [{ label: "Typecheck", status: "failed", exitCode: 1 }] } }

  expect(repairReason(verified)).toBe("test")
  expect(repairReason({ ...verified, verification: { status: "failed", failure: "test-failed", commands: [] } })).toBeUndefined()
  expect(repairReason({ ...verified, humanReview: { decision: "accept", decidedAt: 1 } })).toBeUndefined()
  expect(repairReason({ ...verified, verification: { status: "failed", failure: "test-timeout", commands: [] } })).toBeUndefined()
})

test("repair prepares only a linked branch and starts separately with no client overrides", async () => {
  const parent = { runId, repoId: "repo", branch: "feature/base", task: "Fix test", baseRevision: "a".repeat(40),
    status: "accepted" as const, createdAt: 1 }

  const child = { ...parent, runId: "repair-run", retryOf: runId, branch: "feature/repaired" }

  const pending = { status: "pending" as const, changedPaths: [], effort: "standard" as const, batch: { edit: ["a.ts"], create: [] },
    repair: { reason: "test" as const, comment: "Check failed" }, reviewFeedback: "Feedback" }

  const responses = [child, pending, { ...child, retryOf: "unrelated" }, { ...child, baseRevision: "b".repeat(40) },
    { ...child, task: "Wrong task" }, { ...child, branch: parent.branch }]

  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async () => Response.json(responses.shift()), { preconnect: globalThis.fetch.preconnect },
  ))

  try {
    await Effect.runPromise(Effect.gen(function* () {
      const client = yield* CodeExecutionClient
      expect(yield* client.repair(parent, "test")).toEqual(child)
      expect(fetchMock.mock.calls).toHaveLength(1)
      expect(yield* client.startRepair(child.runId)).toEqual(pending)

      for (let i = 0; i < 4; i++) expect((yield* client.repair(parent, "test").pipe(Effect.flip)).code).toBe("invalid-response")
    }).pipe(Effect.provide(codeExecutionHttpLayer)))
    expect(fetchMock.mock.calls.slice(0, 2).map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      [`/api/efp/runs/${runId}/repair`, "POST", '{"reason":"test"}'],
      ["/api/efp/runs/repair-run/code-execution", "POST", '{"action":"start"}'],
    ])
  } finally {
    fetchMock.mockRestore()
  }
})

test("repair is single flight and ignores a late completion after navigation", () => {
  const submitted = transitionRepair({ type: "ready" }, { type: "prepare" })
  expect(submitted.type).toBe("pending")
  expect(transitionRepair(submitted, { type: "prepare" })).toBe(submitted)
  const failed = transitionRepair(submitted, { type: "failed" })
  expect(failed.type).toBe("failed")
  expect(transitionRepair(failed, { type: "prepare" }).type).toBe("pending")
  const gone = transitionRepair(submitted, { type: "dispose" })
  expect(transitionRepair(gone, { type: "prepared" })).toBe(gone)
})
