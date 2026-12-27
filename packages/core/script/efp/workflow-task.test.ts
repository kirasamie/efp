import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { WorkflowRun } from "@opencode/schema/efp-workflow"
import type { CodeReceipt } from "./workflow/code-receipt"
import { reservedWorkflowBranch } from "./workflow/git-workspace"
import { runWorkflowTask, WorkflowTaskClient } from "./workflow-task"

const repo = { branch: "develop", repoId: "a".repeat(64), baseRevision: "b".repeat(40) }
const task = {
  requestId: "request-1", task: "Private task text", expectedBaseRevision: repo.baseRevision,
  batch: { edit: ["src/view.ts"], create: [] },
}
const parent: WorkflowRun = {
  ...repo, runId: "parent", task: task.task, status: "accepted", createdAt: 1,
  branch: reservedWorkflowBranch({ ...repo, ...task }),
}
const child: WorkflowRun = {
  ...parent, runId: "child", retryOf: parent.runId, branch: "feature/workflow_" + "c".repeat(64),
}
const pending = { status: "pending", changedPaths: [] }
const patch: CodeReceipt = {
  profile: "opencode-v2", attemptId: parent.runId, taskId: parent.runId, revision: repo.baseRevision,
  status: "succeeded", effort: "standard", batch: task.batch, branch: parent.branch!, changedPaths: task.batch.edit,
  models: { decision: "a", developer: "b", reviewer: "c" },
  diff: "private diff", check: "passed", review: "accepted", criteria: ["checked"], completedSteps: 4,
  subtasks: [{ workerIndex: 0, goal: "Edit view", paths: task.batch.edit }],
  sessions: [
    { role: "decision", sessionId: "ses_a", messageIds: ["msg_a", "msg_b"], stepIds: ["msg_c", "msg_d"] },
    { role: "developer", workerIndex: 0, sessionId: "ses_b", parentSessionId: "ses_a", messageIds: ["msg_e"], stepIds: ["msg_f"] },
    { role: "reviewer", sessionId: "ses_c", parentSessionId: "ses_a", messageIds: ["msg_g"], stepIds: ["msg_h"] },
  ],
  verificationConfigured: true,
}
const checked: CodeReceipt = {
  ...patch,
  verification: {
    status: "passed", startedAt: 1, finishedAt: 2,
    commands: [{ label: "private check", status: "passed", exitCode: 0, finishedAt: 2, output: "private test output" }],
  },
}
const accepted: CodeReceipt = {
  ...checked,
  audit: { status: "accepted", attempted: true, comment: "private audit", startedAt: 3, sessionId: "ses_d", messageId: "msg_i", stepId: "msg_j" },
}
const rejected = { ...patch, status: "failed", failure: "review-rejected" }
const ci = { runId: parent.runId, pullNumber: 7, headSha: "d".repeat(40) }
const pinned = { ...pending, effort: patch.effort, models: patch.models, batch: patch.batch }

/** Replace the complete transport and collect only the operations emitted by the real CLI program. */
async function drive(input: object, receipts: unknown[]) {
  const calls: { path: string; body: object }[] = []
  const output: string[] = []
  const api = WorkflowTaskClient.of({
    request: (path, body) => Effect.sync(() => {
      if (body) calls.push({ path, body })
      if (path === "/repository") return repo
      if (path === "/runs" || path === "/runs/parent") return parent
      if (path === "/runs/parent/repair" || path === "/runs/child") return child
      if (path === "/runs/parent/code-execution" || path === "/runs/child/code-execution") return receipts.shift()
      throw new Error("Unexpected route")
    }),
    report: (item) => output.push(JSON.stringify(item)),
  })
  const result = await Effect.runPromise(runWorkflowTask(JSON.stringify(input), repo.repoId).pipe(
    Effect.provideService(WorkflowTaskClient, api),
    Effect.match({ onSuccess: () => "ok", onFailure: (failure) => failure }),
  ))
  return { calls, output, result }
}

test("submits a pinned batch once, uses configured checks and stops after the audit", async () => {
  const flow = await drive(task, [pending, patch, checked, accepted])
  expect(flow.result).toBe("ok")
  expect(flow.calls.map((item) => item.body)).toEqual([
    { repoId: repo.repoId, requestId: task.requestId, expectedBaseRevision: repo.baseRevision, task: task.task },
    { action: "start", batch: task.batch, effort: "standard" }, { action: "test" }, { action: "audit" },
  ])
  expect(flow.output.join("")).not.toMatch(/private|src\/view/i)
  expect(flow.output.at(-1)).toContain('"phase":"verified"')
  expect((await drive(task, [accepted])).calls).toHaveLength(1)
})

test("rejects broad inputs and mismatched replays before generation, without repeating ambiguous commands", async () => {
  for (const input of [
    { ...task, batch: { edit: [], create: [] } }, { ...task, command: "untrusted" },
    { ...task, repair: true, effort: "high" }, { ...task, repairCi: ci },
  ]) expect((await drive(input, [])).calls).toEqual([])
  expect((await drive(task, [{ ...patch, batch: { edit: ["src/other.ts"], create: [] } }])).result).toBe("scope-mismatch")
  expect((await drive({ ...task, models: { decision: "different" } }, [patch])).result).toBe("scope-mismatch")
  const ambiguous = await drive(task, [pending, pending])
  expect(ambiguous.result).toBe("unknown-result")
  expect(ambiguous.calls).toHaveLength(2)
  const regressed = await drive(task, [patch, pending])
  expect(regressed.result).toBe("unknown-result")
  expect(regressed.calls.map((call) => call.body).slice(1)).toEqual([{ action: "test" }])
})

test("permits one linked repair only for definitive review, test or audit rejection", async () => {
  for (const [reason, item] of [
    ["review", rejected],
    ["test", { ...patch, verification: { status: "failed", failure: "test-failed", commands: [] } }],
    ["audit", { ...checked, audit: { status: "rejected", startedAt: 3 } }],
  ] as const) {
    const repair = { reason, comment: "private" }
    const flow = await drive({ ...task, repair: true }, [
      item, { ...pinned, repair }, { ...rejected, attemptId: child.runId, repair },
    ])
    expect(flow.result).toBe("repair-required")
    expect(flow.calls[1]).toEqual({ path: "/runs/parent/repair", body: { reason } })
    expect(flow.calls[2].path).toBe("/runs/child/code-execution")
    expect(flow.calls).toHaveLength(3)
  }
  expect((await drive({ ...task, repair: true }, [{ ...rejected, failure: "interrupted" }])).calls).toHaveLength(1)
  expect((await drive(task, [rejected])).calls).toHaveLength(1)
})

test("operator feedback needs an explicit repair and cannot be replayed as a verified result", async () => {
  const input = { ...task, repair: true, repairReview: parent.runId }
  const returned = { ...accepted, humanReview: { decision: "request-changes", decidedAt: 4, comment: "private" } }
  const repaired = {
    ...accepted, attemptId: child.runId, branch: child.branch,
    repair: { reason: "operator", comment: "private" },
  }
  const original = await drive({ ...task, repair: true }, [returned])
  expect(original.result).toBe("repair-required")
  expect(original.output.join("")).not.toContain("verified")
  expect((await drive(input, [accepted])).calls).toEqual([])
  expect((await drive({ ...input, repairCi: ci }, [returned])).result).toBe("invalid-input")
  const flow = await drive(input, [returned, { ...pinned, repair: repaired.repair }, repaired])
  expect(flow.result).toBe("ok")
  expect(flow.calls).toEqual([
    { path: "/runs/parent/repair", body: { reason: "operator" } },
    { path: "/runs/child/code-execution", body: { action: "start", batch: task.batch, effort: "standard" } },
  ])
  expect(flow.output.join("")).not.toContain("private")
})

test("a CI repair never admits a second parent or starts an unmatched task", async () => {
  const input = { ...task, repair: true, repairCi: ci }
  const approved = { ...accepted, humanReview: { decision: "accept", decidedAt: 4 } }
  const repaired = {
    ...accepted, attemptId: child.runId, branch: child.branch,
    repair: { reason: "ci", comment: "private", pullNumber: ci.pullNumber, headSha: ci.headSha },
  }
  const reserved = { ...pinned, repair: repaired.repair }
  const flow = await drive(input, [approved, reserved, repaired])
  expect(flow.result).toBe("ok")
  expect(flow.calls).toEqual([
    { path: "/runs/parent/repair", body: { reason: "ci", pullNumber: ci.pullNumber, headSha: ci.headSha } },
    { path: "/runs/child/code-execution", body: { action: "start", batch: task.batch, effort: "standard" } },
  ])
  expect((await drive({ ...input, requestId: "another" }, [approved])).calls).toEqual([])
  expect((await drive(input, [pending])).calls).toEqual([])
  const stale = { ...repaired, repair: { ...repaired.repair, headSha: "a".repeat(40) } }
  expect((await drive(input, [approved, stale])).result).toBe("scope-mismatch")
  const rerouted = { ...reserved, models: { ...reserved.models, decision: "other" } }
  expect((await drive(input, [approved, rerouted])).calls).toHaveLength(1)
})
