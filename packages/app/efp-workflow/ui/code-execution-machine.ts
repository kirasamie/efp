import type { CodeExecution } from "../model/code-execution-client"
import type { GitStartError } from "../model/git-start-client"

export type CodeOperation = "read" | "start" | "stop" | "pause" | "resume" | "suggest"
type Request = { readonly method: CodeOperation }

/** Keeps one request in flight for the keyed run panel and coalesces external refreshes. */
export type CodeState =
  | { type: "idle" }
  | { type: "loading"; request: Request; receipt?: CodeExecution; refresh: "idle" | "queued" }
  | { type: "ready"; receipt: CodeExecution }
  | { type: "failed"; receipt?: CodeExecution; method: CodeOperation; code?: GitStartError["code"] }
  | { type: "disposed" }

type Event =
  | { type: "request"; method: CodeOperation }
  | { type: "response"; request: Request; receipt: CodeExecution }
  | { type: "failure"; request: Request; code?: GitStartError["code"] }
  | { type: "dispose" }

/** An unconfirmed write requires a fresh snapshot before another write can be submitted. */
export function codeView(state: CodeState) {
  const receipt = "receipt" in state ? state.receipt : undefined
  const pending = state.type === "loading"
  const failed = state.type === "failed" ? state : undefined
  return {
    pending,
    failed,
    receipt,
    operation: pending ? state.request.method : undefined,
    showStart: !failed && (receipt?.status === "pending" || receipt?.failure === "no-model"),
    showStop: !failed && (receipt?.status === "running" || receipt?.status === "paused"),
    showPause: !failed && receipt?.profile === "opencode-v2" && receipt.status === "running" &&
      !receipt.pauseRequested && receipt.phase !== "verifying" && (receipt.completedSteps ?? 0) < 4,
    showResume: !failed && receipt?.status === "paused",
    poll: state.type === "ready" && (state.receipt.status === "running" || state.receipt.status === "paused"),
  }
}

/** Guards writes synchronously and rejects completions from any other request or a disposed panel. */
export function transitionCode(state: CodeState, event: Event): CodeState {
  if (state.type === "disposed") return state
  if (event.type === "dispose") return { type: "disposed" }
  if (event.type === "request") {
    if (state.type === "loading") {
      return event.method === "read" && state.refresh === "idle" ? { ...state, refresh: "queued" } : state
    }
    const view = codeView(state)
    if (event.method === "start" && !view.showStart) return state
    if (event.method === "suggest" && (!view.showStart || !view.receipt?.recovery)) return state
    if (event.method === "stop" && !view.showStop) return state
    if (event.method === "pause" && !view.showPause) return state
    if (event.method === "resume" && !view.showResume) return state
    return { type: "loading", request: { method: event.method }, receipt: view.receipt, refresh: "idle" }
  }
  if (state.type !== "loading" || state.request !== event.request) return state
  if (event.type === "failure") {
    return { type: "failed", code: event.code, method: event.request.method, receipt: state.receipt }
  }
  return { type: "ready", receipt: event.receipt }
}
