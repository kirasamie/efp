import { expect, test } from "bun:test"
import { clarificationNotice, executionFailureStage } from "./workflow-notices"

test("announces a new clarification only after the current run is observed", () => {
  expect(clarificationNotice(undefined, "awaiting-input")).toBe(false)
  expect(clarificationNotice("accepted", "awaiting-input")).toBe(true)
  expect(clarificationNotice("awaiting-input", "awaiting-input")).toBe(false)
  expect(clarificationNotice("awaiting-input", "accepted")).toBe(false)
})

test("links newly observed failures to their precise stage without replaying old receipts", () => {
  const failure = { status: "failed", failure: "review-rejected", changedPaths: [] } as const
  const running = { status: "running", changedPaths: [] } as const
  expect(executionFailureStage(undefined, failure)).toBeUndefined()
  expect(executionFailureStage(failure, failure)).toBeUndefined()
  expect(executionFailureStage(running, { ...failure, failure: "unsupported-task" })).toBeUndefined()
  expect(executionFailureStage(running, failure)).toBe("review")
  expect(executionFailureStage({ ...running, phase: "analysing" }, { ...failure, failure: "provider-timeout" })).toBe("analysis")
  expect(executionFailureStage({ ...running, phase: "verifying" }, { ...failure, failure: "diff-check-failed" })).toBe("code")
})
