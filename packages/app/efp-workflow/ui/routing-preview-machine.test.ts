import { expect, test } from "bun:test"
import { routingRequestView, transitionRoutingRequest, type RoutingRequest } from "./routing-preview-machine"

test("claims a request once and rejects a replaced attempt's success and failure", () => {
  const idle: RoutingRequest<string> = { type: "idle" }
  const first = transitionRoutingRequest(idle, { type: "start", id: "first" })
  expect(transitionRoutingRequest(first, { type: "start", id: "duplicate" })).toBe(first)
  expect(routingRequestView(first)).toEqual({ pending: true, error: false, value: undefined })

  const reset = transitionRoutingRequest(first, { type: "reset" })
  const second = transitionRoutingRequest(reset, { type: "start", id: "second" })
  expect(transitionRoutingRequest(second, { type: "success", id: "first", value: "obsolete" })).toBe(second)
  expect(transitionRoutingRequest(second, { type: "failure", id: "first" })).toBe(second)
  expect(
    routingRequestView(transitionRoutingRequest(second, { type: "success", id: "second", value: "current" })),
  ).toEqual({
    pending: false,
    error: false,
    value: "current",
  })
})

test("surfaces failures, permits retry and ignores every completion after disposal", () => {
  const idle: RoutingRequest<number> = { type: "idle" }
  const pending = transitionRoutingRequest(idle, { type: "start", id: "first" })
  const failed = transitionRoutingRequest(pending, { type: "failure", id: "first" })
  expect(routingRequestView(failed)).toEqual({ pending: false, error: true, value: undefined })
  const retry = transitionRoutingRequest(failed, { type: "start", id: "retry" })
  const disposed = transitionRoutingRequest(retry, { type: "dispose" })
  expect(transitionRoutingRequest(disposed, { type: "success", id: "retry", value: 42 })).toBe(disposed)
  expect(transitionRoutingRequest(disposed, { type: "failure", id: "retry" })).toBe(disposed)
})
