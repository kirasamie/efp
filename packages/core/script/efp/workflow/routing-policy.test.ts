import type { WorkflowRoutingPreview, WorkflowRoutingProfile } from "@opencode/schema/efp-routing"
import { expect, test } from "bun:test"
import { previewWorkflowRouting, resolvedCodeTask } from "./routing-policy"

const lightweight = { providerId: "fixture", modelId: "small" }
const specialist = { providerId: "fixture", modelId: "medium" }
const strongest = { providerId: "fixture", modelId: "large" }
const unavailable = { providerId: "other", modelId: "small" }
const low = { mode: "auto", effort: "low" } as const
const standard = { mode: "auto", effort: "standard" } as const
const high = { mode: "auto", effort: "high" } as const
const manual = { mode: "manual", model: specialist, reasoning: "medium" } as const
const assignments = [
  { role: "decision", model: specialist, modelClass: "balanced" },
  { role: "developer", model: lightweight, modelClass: "light" },
  { role: "reviewer", model: lightweight, modelClass: "light" },
  { role: "researcher", model: lightweight, modelClass: "light" },
] as const
const profile = {
  version: "fixture-v1",
  models: [
    {
      ...lightweight,
      roleClasses: { developer: "light", reviewer: "light", researcher: "light" },
      available: true,
      reasoningEfforts: [],
    },
    {
      ...specialist,
      roleClasses: { decision: "balanced", reviewer: "light" },
      available: true,
      reasoningEfforts: ["medium"],
    },
    { ...strongest, roleClasses: { decision: "strong" }, available: true, reasoningEfforts: ["high"] },
    { ...unavailable, roleClasses: { decision: "light" }, available: false, reasoningEfforts: [] },
  ],
  auto: {
    low: assignments,
    standard: assignments,
    high: [{ role: "decision", model: strongest, modelClass: "strong" }, ...assignments.slice(1)],
  },
} satisfies WorkflowRoutingProfile

/** Builds a preview against the same local fixture profile for all test paths. */
const preview = (task: string, selection: WorkflowRoutingPreview["selection"] = standard) =>
  previewWorkflowRouting({ task, selection }, profile)

test("answers exact greetings locally in Auto and recognizes a compound request as a code change", () => {
  expect(previewWorkflowRouting({ task: "Привет, как дела?!", selection: standard })).toEqual({
    kind: "local-reply",
    message: "Привет! Я на связи. Чем помочь?",
  })
  expect(previewWorkflowRouting({ task: "Hello!", selection: low })).toEqual({
    kind: "local-reply",
    message: "Hello! How can I help?",
  })
  expect(preview("Привет, исправь тест", low)).toEqual({
    kind: "planned",
    intent: "code-change",
    profileVersion: "fixture-v1",
    steps: [
      { role: "developer", model: lightweight },
      { role: "tests", model: null },
      { role: "reviewer", model: lightweight },
    ],
    maxRevisions: 0,
  })
  expect(preview("Привет!", manual)).toMatchObject({
    kind: "planned",
    intent: "question",
    steps: [{ role: "researcher", model: specialist, reasoning: "medium" }],
  })
})

test("keeps tests and independent review in every code change and uses role policy by Effort", () => {
  const task = "Можешь добавить story для компонента"
  const standardPlan = preview(task, standard)
  expect(standardPlan).toEqual({
    kind: "planned",
    intent: "code-change",
    profileVersion: "fixture-v1",
    steps: [
      { role: "decision", model: specialist },
      { role: "developer", model: lightweight },
      { role: "tests", model: null },
      { role: "reviewer", model: lightweight },
    ],
    maxRevisions: 1,
  })
  expect(preview("Реализовать смарт-компонент на основе других", high)).toMatchObject({
    kind: "planned",
    intent: "code-change",
    maxRevisions: 2,
    steps: [
      { role: "decision", model: strongest },
      { role: "developer", model: lightweight },
      { role: "tests", model: null },
      { role: "reviewer", model: lightweight },
    ],
  })
})

test("plans focused research and simple questions without edit or test steps", () => {
  expect(preview("Провести подробный разбор одного из смарт-компонентов")).toMatchObject({
    kind: "planned",
    intent: "research",
    steps: [
      { role: "decision", model: specialist },
      { role: "researcher", model: lightweight },
    ],
    maxRevisions: 0,
  })
  expect(preview("Как работает git push?", high)).toMatchObject({
    kind: "planned",
    intent: "question",
    steps: [{ role: "researcher", model: lightweight }],
    maxRevisions: 0,
  })
})

test("pauses unclear work or publication and blocks explicit media generation", () => {
  expect(preview("Сделай с этим что-нибудь")).toEqual({ kind: "needs-input", reason: "task-ambiguous" })
  for (const task of [
    "Исправь тест и запушь в GitHub",
    "Исправь тест, потом запушь в develop",
    "Исправь тест, после этого запушь в develop",
    "Fix the test, after that push to develop",
    "Fix the test and then push to develop",
  ]) {
    expect(preview(task, low)).toEqual({ kind: "needs-input", reason: "publication-intent" })
  }
  expect(preview("Git push origin develop", manual)).toEqual({ kind: "needs-input", reason: "publication-intent" })
  expect(preview("Create a short video about the change", high)).toEqual({
    kind: "blocked",
    reason: "unsupported-modality",
  })
  expect(preview("Сгенерируй изображение зимнего леса", high)).toEqual({
    kind: "blocked",
    reason: "unsupported-modality",
  })
})

test("blocks a missing profile, missing role, mismatched class and unavailable assigned model", () => {
  const task = "Fix the failing unit test"
  expect(previewWorkflowRouting({ task, selection: standard })).toEqual({
    kind: "blocked",
    reason: "profile-unavailable",
  })
  const withAssignment = (assignment: WorkflowRoutingProfile["auto"]["standard"][number]) =>
    previewWorkflowRouting(
      { task, selection: standard },
      { ...profile, auto: { ...profile.auto, standard: [assignment, ...assignments.slice(1)] } },
    )
  expect(withAssignment({ role: "decision", model: strongest, modelClass: "balanced" })).toEqual({
    kind: "blocked",
    reason: "model-class-mismatch",
    role: "decision",
  })
  expect(withAssignment({ role: "decision", model: unavailable, modelClass: "light" })).toEqual({
    kind: "blocked",
    reason: "model-unavailable",
    role: "decision",
  })
  expect(
    previewWorkflowRouting(
      { task, selection: standard },
      {
        ...profile,
        auto: { ...profile.auto, standard: [] },
      },
    ),
  ).toEqual({ kind: "blocked", reason: "model-unavailable", role: "decision" })
})

test("Standard checks a model's class separately for each role", () => {
  const task = "Fix the failing unit test"
  const withReviewer = (
    model: typeof specialist,
    modelClass: WorkflowRoutingProfile["auto"]["standard"][number]["modelClass"],
  ) =>
    previewWorkflowRouting(
      { task, selection: standard },
      {
        ...profile,
        auto: {
          ...profile.auto,
          standard: assignments.map((item) => (item.role === "reviewer" ? { ...item, model, modelClass } : item)),
        },
      },
    )
  expect(withReviewer(specialist, "light")).toMatchObject({
    kind: "planned",
    steps: [
      { role: "decision", model: specialist },
      { role: "developer", model: lightweight },
      { role: "tests", model: null },
      { role: "reviewer", model: specialist },
    ],
  })
  expect(withReviewer(specialist, "balanced")).toEqual({
    kind: "blocked",
    reason: "model-class-mismatch",
    role: "reviewer",
  })
  expect(withReviewer(strongest, "strong")).toEqual({
    kind: "blocked",
    reason: "model-class-mismatch",
    role: "reviewer",
  })
})

test("Manual keeps the selected provider and exact model in all roles, and verifies reasoning", () => {
  const task = "Fix the failing unit test"
  expect(preview(task, manual)).toMatchObject({
    kind: "planned",
    steps: [
      { role: "decision", model: specialist, reasoning: "medium" },
      { role: "developer", model: specialist, reasoning: "medium" },
      { role: "tests", model: null },
      { role: "reviewer", model: specialist, reasoning: "medium" },
    ],
  })
  expect(preview(task, { ...manual, reasoning: "high" })).toEqual({
    kind: "blocked",
    reason: "reasoning-unsupported",
    role: "decision",
  })
  expect(preview(task, { mode: "manual", model: unavailable })).toEqual({
    kind: "blocked",
    reason: "model-unavailable",
    role: "decision",
  })
})

test("a clarification may complete a code request but cannot authorize publication or media generation", () => {
  expect(resolvedCodeTask("Сделай с этим что-нибудь", "Обнови тему")).toContain("Обнови тему")
  expect(resolvedCodeTask("Сделай с этим что-нибудь", "Обнови тему и опубликуй её")).toBeUndefined()
  expect(resolvedCodeTask("Сделай что-нибудь и отправь, deploy now", "Fix the bug")).toBeUndefined()
  expect(resolvedCodeTask("Поясни", "Создай видео")).toBeUndefined()
  expect(resolvedCodeTask("Исследуй отмену", "Добавь пример отмены")).toBeUndefined()
  expect(resolvedCodeTask("Поясни", "Что происходит?")).toBeUndefined()
})
