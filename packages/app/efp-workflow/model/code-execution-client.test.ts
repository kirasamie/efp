import { expect, spyOn, test } from "bun:test"
import { Effect, Fiber } from "effect"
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
