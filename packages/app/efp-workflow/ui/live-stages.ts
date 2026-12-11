import type { WorkflowRun, WorkflowRunEvent } from "@opencode/schema/efp-workflow"
import type { CodeExecution } from "../model/code-execution-client"

export const liveStageGroups = [
  { title: "Подготовка", stages: [
    { id: "intake", title: "Постановка задачи", role: "Координатор", detail: "Запись задачи, исходной ревизии и ветки запуска." },
    { id: "analysis", title: "Аналитика", role: "Аналитик", detail: "Уточнения задачи и зафиксированная работа агента анализа." },
    { id: "design", title: "Дизайн", role: "Дизайнер", detail: "Для этого этапа Workflow пока не собирает отдельный результат." },
  ] },
  { title: "Реализация", stages: [
    { id: "code", title: "Разработка", role: "Разработчик", detail: "AI подготавливает изменения в отдельном рабочем дереве Git и проверяет формат diff." },
    { id: "tests", title: "Тестирование", role: "Тестировщик", detail: "Результат появляется после запуска тестов приложения." },
    { id: "review", title: "Ревью кода", role: "AI и решение пользователя", detail: "Проверь сохранённый diff после AI-ревью. Тесты отображаются на отдельном этапе." },
  ] },
  { title: "Интеграция", stages: [
    { id: "pr", title: "Push и PR в develop", role: "GitHub / CI", detail: "Сведения о pull request и проверках по коммиту доступны в отчёте." },
    { id: "deploy", title: "Стенд develop", role: "CI / Docker", detail: "Для завершения этапа требуется ревизия развёрнутого стенда." },
    { id: "regression", title: "Независимая регрессия", role: "Тестировщик", detail: "Для завершения этапа требуется отчёт о проверке стенда." },
  ] },
  { title: "Выпуск", stages: [
    { id: "approval", title: "Решение о выпуске", role: "Сопровождающий", detail: "Выпуск ожидает подтверждения для проверенной ревизии." },
    { id: "release", title: "Выпуск в main", role: "CI / Docker", detail: "Для завершения этапа требуется подтверждение выпуска." },
  ] },
] as const

type LiveStage = typeof liveStageGroups[number]["stages"][number]
export type LiveStageId = LiveStage["id"]
export type StageState = "pending" | "active" | "proposed" | "passed" | "waiting" | "failed" | "stopped" | "changes-requested"

const stages = liveStageGroups.flatMap((group) => [...group.stages])

/** Returns the presentation metadata of a stage selected from the visible cards. */
export function liveStage(id: LiveStageId) {
  return stages.find((stage) => stage.id === id) ?? stages[0]
}

/** Names the server's current phase, including older running receipts without a phase. */
export function codePhaseLabel(phase: CodeExecution["phase"]) {
  switch (phase) {
    case "verifying": return "Применяется и проверяется Git diff"
    case "analysing": return "Анализируется задача"
    case "reviewing": return "Выполняется AI-ревью"
    default: return "Готовится правка"
  }
}

/** Projects verified facts only. A prepared diff does not imply tests, CI or release. */
export function liveStageStates(
  run?: Pick<WorkflowRun, "status">,
  execution?: CodeExecution,
  events: readonly Pick<WorkflowRunEvent, "agent">[] = [],
): Record<LiveStageId, StageState> {
  const analysis = events.findLast(({ agent }) => agent?.role === "decision" || agent?.role === "researcher")?.agent?.status
  const code = execution?.failure === "unsupported-task" ? undefined : execution?.status
  const phase = code === "running" ? execution?.phase : undefined
  const reviewFailure = execution?.failure === "review-rejected" || execution?.failure === "review-unavailable"
  const analysisFinished = phase === "editing" || phase === "reviewing" || phase === "verifying" ||
    execution?.review === "accepted" || reviewFailure || analysis === "succeeded"
  const analysisFailed = execution?.failure === "analysis-unavailable" ||
    execution?.failure === "documentation-not-requested"
  const manual = execution?.humanReview?.decision
  const review = manual === "accept" ? "passed" : manual === "request-changes" ? "changes-requested" :
    execution?.review === "accepted" ? (code === "succeeded" && execution.diff ? "waiting" : "passed") :
      reviewFailure ? "failed" : phase === "reviewing" ? "active" : "pending"
  return {
    intake: run ? "passed" : "pending",
    analysis: run?.status === "awaiting-input" ? "waiting" : analysisFailed ? "failed" :
      analysisFinished ? "passed" : phase === "analysing" || analysis === "started" ? "active" :
        analysis === "failed" ? "failed" : analysis === "interrupted" ? "stopped" : "pending",
    design: "pending",
    code: code === "succeeded" ? "passed" : phase === "reviewing" || reviewFailure ? "proposed" :
      phase === "analysing" || analysisFailed ? "pending" : code === "running" ? "active" :
      execution?.failure === "interrupted" ? "stopped" : code === "failed" ? "failed" : "pending",
    review,
    tests: "pending",
    pr: "pending",
    deploy: "pending",
    regression: "pending",
    approval: "pending",
    release: "pending",
  }
}
