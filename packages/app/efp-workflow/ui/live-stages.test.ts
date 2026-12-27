import { expect, test } from "bun:test"
import { liveStageStates } from "./live-stages"

test("keeps historical diff-only receipts separate from AI review and application tests", () => {
  const states = liveStageStates({ status: "accepted" }, {
    status: "succeeded", changedPaths: ["src/view.tsx"], check: "passed",
  })
  expect(states).toMatchObject({
    intake: "passed", code: "passed", review: "pending", tests: "pending", pr: "pending", release: "pending",
  })
})

test("shows recorded AI review independently of CI and test evidence", () => {
  const base = { status: "accepted" } as const
  expect(liveStageStates(base, {
    status: "succeeded", changedPaths: ["src/view.tsx"], check: "passed", review: "accepted",
  })).toMatchObject({ review: "passed", tests: "pending", regression: "pending", release: "pending" })
  expect(liveStageStates(base, {
    status: "failed", changedPaths: [], failure: "review-rejected",
  })).toMatchObject({ analysis: "passed", code: "proposed", review: "failed", tests: "pending" })
})

test("highlights only the current server phase and marks code as proposed during review", () => {
  const run = { status: "accepted" } as const
  const running = { status: "running", changedPaths: [] } as const
  expect(liveStageStates(run, { ...running, phase: "analysing" })).toMatchObject({
    analysis: "active", code: "pending", review: "pending",
  })
  expect(liveStageStates(run, { ...running, phase: "editing" })).toMatchObject({
    analysis: "passed", code: "active", review: "pending",
  })
  expect(liveStageStates(run, { ...running, phase: "reviewing" })).toMatchObject({
    analysis: "passed", code: "proposed", review: "active", tests: "pending",
  })
  expect(liveStageStates(run, { ...running, status: "failed", failure: "analysis-unavailable" })).toMatchObject({
    analysis: "failed", code: "pending", review: "pending",
  })
})

test("keeps a proposal waiting for manual review and shows the recorded decision", () => {
  const run = { status: "accepted" } as const
  const proposal = { status: "succeeded", review: "accepted", diff: "diff --git a/theme.ts b/theme.ts", changedPaths: ["theme.ts"] } as const
  expect(liveStageStates(run, proposal).review).toBe("waiting")
  expect(liveStageStates(run, { ...proposal, humanReview: { decision: "accept", decidedAt: 12 } })).toMatchObject({
    review: "passed", tests: "pending", release: "pending",
  })
  expect(liveStageStates(run, {
    ...proposal, humanReview: { decision: "request-changes", decidedAt: 12, comment: "Нужны изменения" },
  }).review).toBe("changes-requested")
})

test("uses the last analyst event and gives pending clarification precedence", () => {
  const analyst = { role: "researcher", providerId: "provider", modelId: "model" } as const
  const events = [
    { agent: { ...analyst, status: "started" } },
    { agent: { ...analyst, status: "succeeded" } },
  ] as const
  expect(liveStageStates({ status: "accepted" }, undefined, events).analysis).toBe("passed")
  expect(liveStageStates({ status: "awaiting-input" }, undefined, events).analysis).toBe("waiting")
  expect(Object.values(liveStageStates())).toEqual(Array(11).fill("pending"))
})

test("projects test evidence without marking integration or deployment successful", () => {
  const run = { status: "accepted" } as const
  const receipt = { status: "succeeded", changedPaths: ["theme.ts"], check: "passed", review: "accepted" } as const
  for (const [status, expected] of [["running", "active"], ["passed", "passed"], ["failed", "failed"]] as const) {
    expect(liveStageStates(run, { ...receipt, verification: { status, commands: [] } })).toMatchObject({
      tests: expected, pr: "pending", release: "pending",
    })
  }
})
