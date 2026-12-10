import type { WorkflowRunClarification, WorkflowRunCommand } from "@opencode/schema/efp-workflow"

type Snapshot = WorkflowRunClarification
type Attempt = { readonly id: string; readonly snapshot?: Snapshot; readonly notice?: string }
type Pending = { readonly input: WorkflowRunCommand; readonly snapshot: Snapshot }
type Retry = { readonly type: "read" } | { readonly type: "send"; readonly pending: Pending }

/** Tracks the request, its server snapshot and the exact envelope for uncertain writes. */
export type ClarificationState =
  | { readonly type: "idle" }
  | ({ readonly type: "reading" } & Attempt)
  | { readonly type: "ready"; readonly snapshot: Snapshot; readonly notice?: string }
  | ({ readonly type: "sending"; readonly id: string } & Pending)
  | { readonly type: "failed"; readonly snapshot?: Snapshot; readonly retry: Retry; readonly message: string }
  | { readonly type: "disposed" }

/** Includes attempt IDs on completions so obsolete replies cannot change this card. */
export type ClarificationEvent =
  | { readonly type: "read"; readonly id: string }
  | { readonly type: "snapshot-observed"; readonly snapshot: Snapshot }
  | { readonly type: "ask"; readonly id: string }
  | { readonly type: "answer"; readonly id: string; readonly text: string }
  | { readonly type: "retry"; readonly id: string }
  | { readonly type: "read-succeeded"; readonly id: string; readonly snapshot: Snapshot }
  | { readonly type: "write-succeeded"; readonly id: string; readonly nextId: string }
  | {
      readonly type: "failed"
      readonly id: string
      readonly uncertain: boolean
      readonly message: string
    }
  | { readonly type: "dispose" }

/** Serializes reads and writes and preserves the request ID across an uncertain retry. */
export function transitionClarification(state: ClarificationState, event: ClarificationEvent): ClarificationState {
  if (state.type === "disposed") return state
  if (event.type === "dispose") return { type: "disposed" }
  if (event.type === "read") return state.type === "idle" ? { type: "reading", id: event.id } : state
  if (event.type === "snapshot-observed")
    return state.type === "ready" && event.snapshot.asOfSequence > state.snapshot.asOfSequence
      ? { type: "ready", snapshot: event.snapshot }
      : state
  if (event.type === "retry") {
    if (state.type !== "failed") return state
    if (state.retry.type === "send") return { type: "sending", id: event.id, ...state.retry.pending }

    return { type: "reading", id: event.id, snapshot: state.snapshot }
  }

  if (event.type === "ask" || event.type === "answer") {
    if (state.type !== "ready") return state

    const snapshot = state.snapshot
    const envelope = { requestId: event.id, expectedSequence: snapshot.asOfSequence }
    if (event.type === "ask") {
      if (!snapshot.canRequestClarification) return state

      return { type: "sending", id: event.id, snapshot, input: { ...envelope, command: "ask-clarification" } }
    }

    const checkpoint = snapshot.checkpoint
    const answer = event.text.trim()
    if (snapshot.status !== "awaiting-input" || !checkpoint || checkpoint.answer || !answer || answer.length > 2000) {
      return state
    }

    return {
      type: "sending",
      id: event.id,
      snapshot,
      input: { ...envelope, command: "answer-clarification", checkpointId: checkpoint.checkpointId, answer },
    }
  }

  if ((state.type !== "reading" && state.type !== "sending") || state.id !== event.id) return state
  if (event.type === "read-succeeded") {
    if (state.type !== "reading") return state

    return { type: "ready", snapshot: event.snapshot, notice: state.notice }
  }
  if (event.type === "write-succeeded") {
    if (state.type !== "sending") return state

    return {
      type: "reading",
      id: event.nextId,
      snapshot: state.snapshot,
      notice: state.input.command === "ask-clarification" ? "Уточнение сохранено." : "Ответ сохранён.",
    }
  }

  const retry: Retry =
    state.type === "sending" && event.uncertain
      ? { type: "send", pending: { snapshot: state.snapshot, input: state.input } }
      : { type: "read" }
  return { type: "failed", snapshot: state.snapshot, retry, message: event.message }
}

/** Derives visible controls and messages from the current phase and snapshot. */
export function clarificationView(state: ClarificationState) {
  const snapshot = "snapshot" in state ? state.snapshot : undefined
  const checkpoint = snapshot?.checkpoint
  const ready = state.type === "ready"
  const busy = state.type === "reading" || state.type === "sending"

  return {
    checkpoint,
    showAsk: snapshot?.canRequestClarification === true,
    showAnswer: snapshot?.status === "awaiting-input" && !!checkpoint && !checkpoint.answer,
    showResume: snapshot?.status === "stopped" && !!checkpoint && !checkpoint.answer,
    enabled: ready,
    showEmpty: ready && !checkpoint && !snapshot?.canRequestClarification,
    error: state.type === "failed" ? state.message : undefined,
    retryLabel:
      state.type === "failed" ? (state.retry.type === "send" ? "Повторить отправку" : "Обновить уточнение") : undefined,
    notice: busy ? (state.type === "reading" ? "Читаем уточнение…" : "Сохраняем…") : ready ? state.notice : undefined,
  }
}
