import { expect, test } from "bun:test"
import { mvpProgress, mvpTasks, type MvpTask } from "./mvp-roadmap"

test("counts only completed local MVP tasks and stays below 100 until they are all done", () => {
  const task = { id: "sample", title: "Sample", detail: "Test task", status: "done", scope: "mvp" } satisfies MvpTask
  const later = { ...task, scope: "later" } as const
  const open = { ...task, status: "blocked" } as const

  expect(mvpProgress([task, later, open])).toEqual({ done: 1, total: 2, percent: 50 })
  expect(mvpProgress([later])).toEqual({ done: 0, total: 0, percent: 0 })
  expect(mvpProgress([task, later])).toEqual({ done: 1, total: 1, percent: 100 })
})

test("the bundled roadmap has unique task identifiers", () => {
  expect(new Set(mvpTasks.map((task) => task.id)).size).toBe(mvpTasks.length)
  expect(mvpTasks.some((task) => task.scope === "mvp")).toBe(true)
})

test("schedules OpenCode Desktop after the Workflow backend and keeps its web client beyond MVP", () => {
  const local = mvpTasks.filter((task) => task.scope === "mvp").map((task) => task.id)
  const backend = local.indexOf("github-adapter")

  expect(backend).toBeGreaterThanOrEqual(0)
  expect(local.slice(backend + 1)).toEqual([
    "desktop-coder",
    "desktop-provider",
    "desktop-modes",
    "desktop-agent-trace",
    "desktop-edit-flow",
    "desktop-model-discovery",
    "desktop-auto-profile",
    "desktop-auto-profile-settings",
    "desktop-auto-delegation-eval",
    "local-regression",
  ])
  const later = mvpTasks.filter((task) => task.scope === "later").map((task) => task.id)
  expect(later.slice(0, 3)).toEqual(["dependency-remediation", "release-security", "coder-web"])
})
