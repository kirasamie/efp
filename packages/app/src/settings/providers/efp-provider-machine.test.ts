import { expect, test } from "bun:test"
import { transitionProviderSettings } from "./efp-provider-machine"

test("shows the saved connection alongside a catalog failure and permits a retry", () => {
  const first = Symbol()
  const started = transitionProviderSettings({ type: "idle" }, { type: "start", attempt: first })
  const saved = transitionProviderSettings(started, { type: "report", attempt: first, status: "saved" })
  const failed = transitionProviderSettings(saved, { type: "finish", attempt: first, failure: "timeout" })
  expect(failed).toEqual({ type: "idle", status: "saved", failure: "timeout" })

  const second = Symbol()
  const retry = transitionProviderSettings(failed, { type: "start", attempt: second })
  expect(transitionProviderSettings(retry, { type: "report", attempt: first, status: "catalogLoaded" })).toBe(retry)
  const loaded = transitionProviderSettings(retry, { type: "report", attempt: second, status: "catalogLoaded" })
  expect(transitionProviderSettings(loaded, { type: "finish", attempt: second })).toMatchObject({
    type: "idle",
    status: "catalogLoaded",
  })
})

test("serializes concurrent operations and ignores completion after disposal", () => {
  const attempt = Symbol()
  const started = transitionProviderSettings({ type: "idle" }, { type: "start", attempt })
  expect(transitionProviderSettings(started, { type: "start", attempt: Symbol() })).toBe(started)
  const disposed = transitionProviderSettings(started, { type: "dispose" })
  expect(transitionProviderSettings(disposed, { type: "finish", attempt })).toBe(disposed)
})
