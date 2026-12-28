import { expect, test } from "bun:test"
import { summarizeRunPage } from "./run-summary"
import type { WorkflowRun } from "@opencode/schema/efp-workflow"

test("summarizeRunPage returns empty array for empty input", () => {
  expect(summarizeRunPage([])).toEqual([])
})

test("summarizeRunPage groups and counts mixed and repeated statuses", () => {
  const runs: readonly Pick<WorkflowRun, "status">[] = [
    { status: "accepted" },
    { status: "accepted" },
    { status: "awaiting-input" },
    { status: "accepted" },
    { status: "stopped" },
    { status: "stopped" },
    { status: "awaiting-input" }
  ]
  expect(summarizeRunPage(runs)).toEqual([
    { status: "accepted", count: 3 },
    { status: "awaiting-input", count: 2 },
    { status: "stopped", count: 2 }
  ])
})

test("summarizeRunPage preserves first-seen status order", () => {
  const runs: readonly Pick<WorkflowRun, "status">[] = [
    { status: "stopped" },
    { status: "accepted" },
    { status: "accepted" },
    { status: "awaiting-input" },
    { status: "stopped" },
    { status: "awaiting-input" }
  ]
  expect(summarizeRunPage(runs)).toEqual([
    { status: "stopped", count: 2 },
    { status: "accepted", count: 2 },
    { status: "awaiting-input", count: 2 }
  ])
})

test("summarizeRunPage works independently for consecutive pages", () => {
  const page1: readonly Pick<WorkflowRun, "status">[] = [
    { status: "accepted" },
    { status: "accepted" }
  ]
  const page2: readonly Pick<WorkflowRun, "status">[] = [
    { status: "stopped" },
    { status: "awaiting-input" },
    { status: "stopped" }
  ]
  expect(summarizeRunPage(page1)).toEqual([
    { status: "accepted", count: 2 }
  ])
  expect(summarizeRunPage(page2)).toEqual([
    { status: "stopped", count: 2 },
    { status: "awaiting-input", count: 1 }
  ])
})
