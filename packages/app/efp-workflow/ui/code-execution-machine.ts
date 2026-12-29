import type { CodeExecution, CodeUsage, RepairReason } from "../model/code-execution-client"
import type { GitStartError } from "../model/git-start-client"

/** Trim empty lines only at the UI boundary. An enabled empty pair delegates selection to the analyst. */
export function batchDraft(draft: { enabled: boolean; edit: string; create: string }) {
  if (!draft.enabled) return { count: 0 }
  const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const batch = { edit: lines(draft.edit), create: lines(draft.create) }
  const paths = [...batch.edit, ...batch.create]
  const count = paths.length

  if (count > 12) return { count, error: "Укажи не больше 12 файлов в обоих списках вместе." }

  if (new Set(paths.map((path) => path.toLowerCase())).size !== count) return { count, error: "Каждый путь можно указать только один раз." }

  return { batch, count }
}

/** A revision can reuse its assignments. Count only the model steps before verification. */
export function codeSteps(receipt: CodeExecution) {
  if (receipt.subtasks?.length) return receipt.subtasks.length + (receipt.repair?.reusePlan ? 2 : 3)

  return receipt.batch ? undefined : 4
}

/** Preserve missing measurements and avoid counting cached input twice. */
export function usageParts(usage: CodeUsage) {
  const input = usage.inputTokens
  const cached = usage.cachedTokens
  const output = usage.outputTokens

  return {
    uncached: input !== undefined && cached !== undefined && input >= cached ? input - cached : undefined,
    total: usage.knownTokens ?? (input !== undefined && output !== undefined ? input + output : undefined),
  }
}

/** One linked repair is available for explicit Standard batches with a recorded rejection. */
export function repairReason(receipt: CodeExecution, retryOf?: string): RepairReason | undefined {
  if (retryOf || receipt.repair || receipt.effort !== "standard") return

  if (!receipt.batch || !(receipt.batch.edit.length || receipt.batch.create.length)) return

  if (receipt.retryAllowed === false || !receipt.models || !receipt.attemptId || receipt.taskId !== receipt.attemptId) return

  if (receipt.humanReview) {
    if (receipt.status === "succeeded" && receipt.review === "accepted" && receipt.diff &&
      receipt.humanReview.decision === "request-changes" && receipt.humanReview.comment?.trim() &&
      receipt.humanReview.comment.length <= 720) return "operator"

    return
  }

  if (receipt.status === "failed" && receipt.failure === "review-rejected" && receipt.reviewFeedback?.trim()) return "review"

  if (receipt.status !== "succeeded" || receipt.review !== "accepted" || !receipt.diff) return

  if (receipt.verification?.status === "passed" && receipt.audit?.status === "rejected" && receipt.audit.comment?.trim()) return "audit"

  if (receipt.verification?.failure === "test-failed" && receipt.verification.commands.some((command) =>
    command.status === "failed" && command.exitCode !== undefined && command.exitCode !== 0)) return "test"
}

export type RepairState = { type: "ready" | "pending" | "failed" | "disposed" }

type RepairEvent = { type: "prepare" | "prepared" | "failed" | "dispose" }

/** Only one preparation may run per parent. A retry resolves the same server-side branch. */
export function transitionRepair(state: RepairState, event: RepairEvent): RepairState {
  if (state.type === "disposed") return state

  if (event.type === "dispose") return { type: "disposed" }

  if (event.type === "prepare") return state.type === "pending" ? state : { type: "pending" }

  if (state.type !== "pending") return state

  return { type: event.type === "failed" ? "failed" : "ready" }
}

export type CodeOperation = "read" | "start" | "estimate" | "stop" | "pause" | "resume" | "suggest"

type Request = { readonly method: CodeOperation; readonly selection?: string }

/** Keeps one request in flight for the keyed run panel and coalesces external refreshes. */
export type CodeState =
  | { type: "idle" }
  | { type: "loading"; request: Request; receipt?: CodeExecution; refresh: "idle" | "queued" }
  | { type: "ready"; receipt: CodeExecution; selection?: string }
  | { type: "failed"; receipt?: CodeExecution; method: CodeOperation; code?: GitStartError["code"] }
  | { type: "disposed" }

type Event =
  | { type: "request"; method: CodeOperation; selection?: string }
  | { type: "response"; request: Request; receipt: CodeExecution }
  | { type: "failure"; request: Request; code?: GitStartError["code"] }
  | { type: "dispose" }

/** An unconfirmed write requires a fresh snapshot before another write can be submitted. */
export function codeView(state: CodeState) {
  const receipt = "receipt" in state ? state.receipt : undefined
  const pending = state.type === "loading"
  const failed = state.type === "failed" ? state : undefined
  const total = receipt && codeSteps(receipt)

  return {
    total,
    pending,
    failed,
    receipt,
    selection: state.type === "ready" ? state.selection : undefined,
    operation: pending ? state.request.method : undefined,
    showStart: !failed && (receipt?.status === "pending" || receipt?.failure === "no-model"),
    showStop: !failed && (receipt?.status === "running" || receipt?.status === "paused"),
    showPause: !failed && receipt?.profile === "opencode-v2" && receipt.status === "running" &&
      !receipt.pauseRequested && receipt.phase !== "verifying" && (total === undefined || (receipt.completedSteps ?? 0) < total),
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

    if ((event.method === "start" || event.method === "estimate") && !view.showStart) return state
    if (event.method === "estimate" && !view.receipt?.budgetRequired) return state
    if (event.method === "start" && view.receipt?.budgetRequired &&
        (!view.receipt.budget?.quoteId || !event.selection || event.selection !== view.selection)) return state

    if (event.method === "suggest" && (!view.showStart || view.receipt?.repair || !view.receipt?.recovery)) return state

    if (event.method === "stop" && !view.showStop) return state

    if (event.method === "pause" && !view.showPause) return state

    if (event.method === "resume" && !view.showResume) return state

    return { type: "loading", request: { method: event.method, ...(event.selection && { selection: event.selection }) }, receipt: view.receipt, refresh: "idle" }
  }

  if (state.type !== "loading" || state.request !== event.request) return state

  if (event.type === "failure") {
    return { type: "failed", code: event.code, method: event.request.method, receipt: state.receipt }
  }

  return { type: "ready", receipt: event.receipt,
    ...(event.receipt.status === "pending" && event.receipt.budgetRequired && { selection: event.request.selection }) }
}
