import { afterEach, expect, jest, test } from "bun:test"
import { createRoot } from "solid-js"
import { NEW_SESSION_CREATE_TIMEOUT_MS } from "./machine"
import { createWorkspaceSession } from "./workspace-session"

afterEach(() => {
  jest.useRealTimers()
})

function fixture() {
  const requests: { directory: string; id: string; result: ReturnType<typeof Promise.withResolvers<void>> }[] = []
  const opened: string[] = []
  return createRoot((dispose) => {
    const controller = createWorkspaceSession({
      directory: "/project",
      create: ({ id, location }) => {
        const result = Promise.withResolvers<void>()
        requests.push({ directory: location.directory, id, result })
        return result.promise
      },
      open: (id) => opened.push(id),
    })
    return { controller, requests, opened, dispose }
  })
}

test("opening an existing checkout creates one empty session only on demand and waits for acknowledgment", async () => {
  const f = fixture()
  expect(f.requests).toHaveLength(0)
  f.controller.start()
  f.controller.start()
  expect(f.requests).toHaveLength(1)
  expect(f.requests[0].directory).toBe("/project")
  expect(f.opened).toEqual([])
  f.requests[0].result.resolve()
  await f.requests[0].result.promise
  expect(f.opened).toEqual([f.requests[0].id])
  f.dispose()
})

test("leaving a draft never routes a late creation into another project", async () => {
  const f = fixture()
  f.controller.start()
  f.dispose()
  f.requests[0].result.resolve()
  await f.requests[0].result.promise
  expect(f.opened).toEqual([])
})

test("failure and timeout leave the draft intact and never automatically repeat a write", async () => {
  jest.useFakeTimers()
  const f = fixture()
  f.controller.start()
  f.requests[0].result.reject(new Error("offline"))
  await f.requests[0].result.promise.catch(() => undefined)
  expect(f.controller.status()).toBe("failed")
  f.controller.start()
  jest.advanceTimersByTime(NEW_SESSION_CREATE_TIMEOUT_MS)
  expect(f.controller.status()).toBe("unknown")
  f.requests[1].result.resolve()
  await f.requests[1].result.promise
  expect(f.requests).toHaveLength(2)
  expect(f.opened).toEqual([])
  f.dispose()
})
