import type { CodeExecution, HumanReviewInput } from "../model/code-execution-client"

export type ReviewAction = "read" | "audit" | HumanReviewInput

/** Reconciliation keeps the original intent only to compare it to the server's receipt. */
export type ReviewState =
  | { type: "ready"; notice?: string }
  | { type: "busy"; intent: ReviewAction }
  | { type: "unknown"; intent: ReviewAction }
  | { type: "disposed" }

type ReviewEvent =
  | { type: "request"; action: ReviewAction }
  | { type: "failure" }
  | { type: "response"; receipt: CodeExecution }

/** The v2 acceptance gate includes a separate review of the verified diff. */
export function reviewView(state: ReviewState, receipt: CodeExecution, active: boolean) {
  const tested = receipt.verification?.status === "passed"
  const pending = receipt.audit?.status === "running"
  const finalReview = receipt.profile === "opencode-v2"
  const unlocked = active && !!receipt.diff && !receipt.humanReview && state.type === "ready" &&
    receipt.verification?.status !== "running" && !pending
  const audit = tested && finalReview && !receipt.audit && !receipt.humanReview && !!receipt.diff
  return {
    busy: state.type === "busy",
    savingDecision: (state.type === "busy" || state.type === "unknown") && typeof state.intent !== "string",
    unknown: state.type === "unknown",
    notice: state.type === "ready" ? state.notice : undefined,
    poll: state.type === "ready" && pending,
    tested,
    showAudit: audit,
    canAudit: audit && unlocked,
    canReturn: unlocked,
    canAccept: unlocked && tested && (!finalReview || receipt.audit?.status === "accepted"),
  }
}

/** Serializes decisions and audit requests. After an uncertain response only a read is safe. */
export function transitionReview(state: ReviewState, event: ReviewEvent, view: ReturnType<typeof reviewView>): ReviewState {
  if (state.type === "disposed") return state
  if (event.type === "request") {
    if (state.type === "busy") return state
    const action = event.action
    if (action === "read") return { type: "busy", intent: state.type === "unknown" ? state.intent : action }
    if (action === "audit" ? !view.canAudit : action.decision === "accept" ? !view.canAccept :
      !view.canReturn || !action.comment?.trim()) return state
    return { type: "busy", intent: action }
  }
  if (state.type !== "busy") return state
  if (event.type === "failure") return { type: "unknown", intent: state.intent }
  if (state.intent === "read") return { type: "ready" }
  if (state.intent === "audit") {
    return event.receipt.audit ? { type: "ready" } :
      { type: "ready", notice: "Итоговое ревью не запущено. Сверь результаты проверок и рабочую копию." }
  }
  const saved = event.receipt.humanReview
  if (!saved) return { type: "ready", notice: "Решение не сохранено. Сверь состояние запуска, проверки и изменения в рабочем дереве." }
  if (saved.decision !== state.intent.decision || saved.comment !== state.intent.comment)
    return { type: "ready", notice: "Для этой правки уже сохранено другое решение. Показан вердикт сервера." }
  return { type: "ready" }
}
