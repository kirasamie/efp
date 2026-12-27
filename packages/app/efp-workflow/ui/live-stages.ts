import type { WorkflowRun, WorkflowRunEvent } from "@opencode/schema/efp-workflow"
import type { CodeExecution } from "../model/code-execution-client"
import type { CodeOperation } from "./code-execution-machine"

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
export type StageState = "pending" | "active" | "paused" | "proposed" | "passed" | "waiting" | "failed" | "stopped" | "changes-requested"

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

/** A pause request becomes a pause only when the server confirms the checkpoint. */
export function codeStatus(receipt: CodeExecution, operation?: CodeOperation) {
  if (operation === "stop") return "Останавливается подготовка правки…"
  if (operation === "resume") return "Возобновляется подготовка правки…"
  if (operation === "pause" || (receipt.status === "running" && receipt.pauseRequested)) return "Пауза после текущего шага"
  if (receipt.status === "paused") return "Подготовка правки на паузе"
  if (receipt.status === "running") return codePhaseLabel(receipt.phase)
  if (receipt.status === "pending") return "Ожидает запуска"
  if (receipt.status === "failed") return receipt.failure === "interrupted" ? "Подготовка правки прервана" : "Правка не подготовлена"
  if (receipt.profile === "opencode-v2") return "Правка подготовлена"
  return receipt.review === "accepted" ? "Правка принята AI-ревью" : "Diff подготовлен · соответствие задаче не проверено"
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
  const analysisFinished = (execution?.completedSteps ?? 0) >= 2 || phase === "editing" || phase === "reviewing" || phase === "verifying" ||
    execution?.review === "accepted" || reviewFailure || analysis === "succeeded"
  const analysisFailed = execution?.failure === "analysis-unavailable" ||
    execution?.failure === "documentation-not-requested"
  const manual = execution?.humanReview?.decision
  const audit = execution?.audit?.status
  const review = manual === "accept" ? "passed" : manual === "request-changes" ? "changes-requested" :
    audit === "running" ? "active" : audit === "failed" || audit === "rejected" ? "failed" :
    execution?.profile === "opencode-v2" && code === "succeeded" ?
      execution.verification?.status === "passed" ? "waiting" : "pending" :
    execution?.review === "accepted" ? (code === "succeeded" && execution.diff ? "waiting" : "passed") :
      reviewFailure ? "failed" : phase === "reviewing" ? "active" : "pending"
  return {
    intake: run ? "passed" : "pending",
    analysis: run?.status === "awaiting-input" ? "waiting" : analysisFailed ? "failed" :
      analysisFinished ? "passed" : code === "paused" ? "paused" : phase === "analysing" || analysis === "started" ? "active" :
        analysis === "failed" ? "failed" : analysis === "interrupted" ? "stopped" : "pending",
    design: "pending",
    code: code === "paused" ? "paused" : code === "succeeded" ? "passed" : phase === "reviewing" || reviewFailure ? "proposed" :
      phase === "analysing" || analysisFailed ? "pending" : code === "running" ? "active" :
      execution?.failure === "interrupted" ? "stopped" : code === "failed" ? "failed" : "pending",
    review,
    tests: execution?.verification?.status === "passed" ? "passed" :
      execution?.verification?.status === "running" ? "active" :
        execution?.verification?.status === "failed" ? "failed" : "pending",
    pr: "pending",
    deploy: "pending",
    regression: "pending",
    approval: "pending",
    release: "pending",
  }
}
