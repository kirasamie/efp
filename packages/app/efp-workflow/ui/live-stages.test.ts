import { expect, test } from "bun:test"
import { liveStageStates, pipelineTaskTitle } from "./live-stages"

test("keeps a short workflow title even with a long brief or a path without spaces", () => {
  expect(pipelineTaskTitle("Обновить список")).toBe("Обновить список")
  expect(pipelineTaskTitle("Обновить список\nСохранить выбор")).toBe("Обновить список")
  expect(pipelineTaskTitle("Обновить список запусков. " + "Условие. ".repeat(20))).toBe("Обновить список запусков.")
  expect(pipelineTaskTitle("📁".repeat(160))).toBe("📁".repeat(100) + "…")
})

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

test("confirms only a human-accepted PR with matching stored head and a direct GitHub pull URL", () => {
  const run = { status: "accepted" } as const
  const headSha = "a".repeat(40)
  const snapshot = { pullUrl: "https://github.com/example/project/pull/42", headSha, checkedAt: 123, state: "passed", findings: [] } as const
  const publication = { pullNumber: 42, headSha, snapshot }

  const receipt = {
    status: "succeeded", changedPaths: ["src/view.ts"], humanReview: { decision: "accept", decidedAt: 12 }, publication,
  } as const

  expect(liveStageStates(run, receipt)).toMatchObject({ pr: "passed", deploy: "pending", regression: "pending", approval: "pending", release: "pending" })
  expect(liveStageStates(run, { ...receipt, humanReview: undefined }).pr).toBe("pending")
  expect(liveStageStates(run, { ...receipt, humanReview: { decision: "request-changes", decidedAt: 1 } }).pr).toBe("pending")

  for (const patch of [
    { headSha: "b".repeat(40) }, { headSha: null }, { pullUrl: null },
    { pullUrl: "https://github.com/example/project/pull/41" },
    { pullUrl: "https://github.com/example/project/actions/runs/42" },
    { pullUrl: "https://github.com/example/project/pull/42#issuecomment-1" },
    { pullUrl: "https://github.com/../project/pull/42" },
    { pullUrl: "https://github.com.invalid/example/project/pull/42" },
  ]) {
    expect(liveStageStates(run, { ...receipt, publication: { ...publication, snapshot: { ...snapshot, ...patch } } }).pr)
      .not.toBe("passed")
  }

  for (const [state, expected] of [["pending", "active"], ["blocked", "failed"], ["stale", "failed"], ["unavailable", "pending"]] as const) {
    expect(liveStageStates(run, { ...receipt, publication: { ...publication, snapshot: { ...snapshot, state } } }).pr).toBe(expected)
  }
})
