import type { LLMRequest } from "@opencode/ai/effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { Context, Option, Predicate, Schema } from "effect"
import type { Tool } from "../tool.js"
import type { SessionMessage } from "./message.js"
import { expressionEvidence } from "./efp-expression.js"
import * as WorkerEdit from "./efp-worker-edit.js"
import { isEfpReviewRequest } from "./efp-review.js"

/** Auto checks are evidence for the next ordinary step, never authority to run tools. */
export const instructions = [
  "EFP Auto verification. Check the actual change and an edge case. For overlapping quantities, count each part once at its own rate. Normalize units first. Verify scale against one whole unit.",
  "Fix a demonstrated error within permissions, then recheck. Stop after two failed corrections and report unresolved issues. Never bypass a denial, run forbidden commands or repeat an uncertain write.",
].join(" ")

export const leadInstructions = [
  "Delegate the change itself, not a suggestion. Give the worker exact constraints, units, and any allowed example calls verbatim. Request the declaration and saved line.",
  "Preserve the user's rules and exceptions in the brief, including each distinct rate. Let the worker derive the solution independently. Do not prescribe an unverified formula or discard a condition because two quantities overlap.",
  "A worker writes directly to the shared project. Review its result. If correct, answer immediately without tools. Never apply the worker's patch a second time.",
  "Compute the requested answers independently for each version, respecting the requested format. Do not copy previous claims.",
].join(" ")

export const reviewInstructions = [
  "Independent check required before the final answer. The saved return value disagrees with a supplied example or ignores an input the user named and set to a nonzero value.",
  "Treat computed values as observations of the current code, never as the requested result. Reconstruct the rule from the original user request and the source data. The worker brief may have dropped a requirement.",
  "Vary the omitted input while keeping the others fixed. If a total includes a differently valued subset, account for the remainder and the subset at their own rates. Check both endpoints.",
  "If the worker quotes only an expression, replace only that exact expression with another expression. Do not add a return keyword or markup. Respect restrictions on further reads.",
  "For a mandatory edit_review decision, provide check and decision in the same call. Verify the behavior at the boundary before choosing. For correct, replace the exact reported text once, then verify the saved result. For keep, cite the user's explicit exception. Otherwise choose unresolved. Never assume a write is required.",
].join(" ")

export const correctionOnly =
  "The worker already saved its reported change. Edit only to correct a specific verified defect. Do not target pre-edit text."

export const workerInstructions = [
  "Preserve names from the source even if the brief uses different terms. Make the smallest requested change. For one expression use values directly.",
  "A successful write is already applied. Check the change. If correct, finish immediately. Never confirm by editing, or replace text with itself.",
  "Return the exact saved lines, including the function declaration when allowed. Do not paraphrase code.",
].join(" ")

export const stalledInstructions =
  "Two edits of the same text failed without progress. Tools are now disabled. Report the last confirmed result and any unresolved issues. Do not claim the rejected edits changed a file."

type Task = {
  readonly decision?: boolean
  readonly receipt?: WorkerEdit.Receipt
  readonly examples: string
  readonly signatures: ReadonlySet<string>
}

/** Bound to execution of an advertised tool. Child requests get their own context. */
export const Current = Context.Reference<Task | undefined>("@opencode/EfpVerification/Current", {
  defaultValue: () => undefined,
})

export type Turn = {
  readonly text: string
  readonly worker: boolean
  readonly stalled: boolean
  readonly duplicate: boolean
  readonly stoppedReview: boolean
  readonly receipt?: WorkerEdit.Receipt
}

function emptyEdit(tool: SessionMessage.AssistantTool) {
  if (tool.executed || tool.name !== "edit" || tool.state.status !== "error") return
  const { path, oldString, newString } = tool.state.input
  if (typeof path !== "string" || typeof oldString !== "string" || oldString !== newString) return
  if (
    tool.state.error.type !== "tool.execution" ||
    tool.state.error.message !== "No changes to apply: oldString and newString are identical."
  )
    return
  return { path, text: oldString }
}

function failedTarget(tool: SessionMessage.AssistantTool) {
  const empty = emptyEdit(tool)
  if (empty) return { ...empty, reason: "identical" }
  if (tool.executed || tool.name !== "edit" || tool.state.status !== "error") return
  const { path, oldString } = tool.state.input
  const error = tool.state.error
  if (typeof path !== "string" || typeof oldString !== "string" || error.type !== "tool.execution") return
  if (error.message.startsWith("Could not find oldString in " + path + "."))
    return { path, text: oldString, reason: "missing" }
}

/** Only the current turn. A different edit, another tool or a fresh instruction resets the pair. */
function repeatedFailedEdit(messages: readonly SessionMessage.Info[]) {
  let first: ReturnType<typeof failedTarget>
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type !== "assistant") break
    for (let j = message.content.length - 1; j >= 0; j--) {
      const part = message.content[j]
      if (part.type !== "tool") continue
      if (
        first &&
        !part.executed &&
        part.name === "read" &&
        part.state.status === "completed" &&
        part.state.input.path === first.path
      )
        continue
      const edit = failedTarget(part)
      if (!edit) return false
      if (first) return edit.reason === first.reason && edit.path === first.path && edit.text === first.text
      first = edit
    }
  }
  return false
}

/** A steer without its own pin cannot re-enable corrections on a review. Unmarked legacy workers abstain. */
export function taskFor(messages: readonly SessionMessage.Info[]) {
  const request = messages.findLast((message) => message.type === "user")
  if (!request?.efpModelPin?.autoEffort) return
  const role = request.metadata?.efpAutoReview
  if (role === true || (request.efpModelPin.autoWorker && role !== false)) return
  if (isEfpReviewRequest(request.text, request.metadata?.displayText) || isEfpReviewRequest(request.text)) return
  // Don't sample partial examples from long requests. The loop guard is independent of parsing.
  const text = request.text.length <= 16384 ? request.text : ""
  const worker = !!request.efpModelPin.autoWorker
  const last = messages.at(-1)
  const review =
    !worker &&
    last?.type === "assistant" &&
    last.content.some(
      (part) =>
        part.type === "tool" &&
        !part.executed &&
        part.name === "edit" &&
        part.state.status === "error" &&
        part.state.metadata?.efpDecision === true,
    )
  return {
    text,
    worker,
    stoppedReview: !!review && WorkerEdit.recent(messages, messages.length - 1)?.needsReview === true,
    stalled: repeatedFailedEdit(messages),
    duplicate: !worker && WorkerEdit.skipped(messages),
    receipt: worker ? undefined : WorkerEdit.recent(messages),
  } satisfies Turn
}

/** A signature is usable only if the recipient already saw its exact name and parameter order. */
function signature(text: string) {
  const found = /\b([A-Za-z_$][\w$]{0,80})\s*\(([A-Za-z_$][\w$, \t]{0,255})\)/.exec(text)
  return found && found[1] + "(" + found[2].replace(/[ \t]/g, "") + ")"
}

function remember(known: Set<string>, text: string) {
  for (const line of text.slice(0, 16384).split("\n")) {
    if (known.size >= 64) return
    const key = signature(line)
    if (key) known.add(key)
  }
}

/** Collect bounded, model-visible evidence. No additional read or cross-session lookup. */
export function prepare(examples: string, messages: LLMRequest["messages"], receipt?: WorkerEdit.Receipt): Task {
  let visible: WorkerEdit.Receipt | undefined
  let bound = false
  let calls = 0
  let results = 0
  const signatures = new Set<string>()
  remember(signatures, examples)
  for (const message of messages.slice(-24)) {
    if (receipt && message.role === "assistant") {
      for (const part of message.content) {
        if (part.type !== "tool-call" || part.id !== receipt.callID) continue
        calls++
        if (message.id === receipt.messageID && part.name === "subagent" && !part.providerExecuted && !part.namespace)
          bound = true
      }
    }
    if (message.role !== "tool") continue
    for (const part of message.content) {
      if (receipt && part.id === receipt.callID) results++
      if (part.name !== "read" && part.name !== "subagent") continue
      if (part.result.type !== "text" || typeof part.result.value !== "string") continue
      remember(signatures, part.result.value)
      // A context hook may have withheld or rewritten this worker's result.
      if (
        receipt &&
        bound &&
        part.name === "subagent" &&
        !part.namespace &&
        !part.providerExecuted &&
        part.id === receipt.callID &&
        part.result.value === receipt.report
      )
        visible = receipt
    }
  }
  return { examples, signatures, receipt: calls === 1 && results === 1 ? visible : undefined }
}

const mutations = new Set(["edit", "patch", "write"])
const decodeFile = Schema.decodeUnknownOption(FileDiff.Info)
const marker = "\n\n[EFP check] "

/** Only a single added return line, in a single committed JS hunk, is eligible for numeric evidence. */
function inspect(files: unknown, reported: string, task: Task) {
  if (!Array.isArray(files) || files.length !== 1 || !reported || reported.length > 8192) return
  const decoded = decodeFile(files[0])
  if (Option.isNone(decoded)) return
  const file = decoded.value
  if (file.additions !== 1 || file.more || file.patch.length > 16384 || !/\.[cm]?[jt]s$/i.test(file.file)) return
  const lines = file.patch.split("\n")
  const hunk = lines.findIndex((line) => line.startsWith("@@ "))
  if (hunk < 0 || lines.findLastIndex((line) => line.startsWith("@@ ")) !== hunk) return
  const change = lines.slice(hunk + 1)
  const index = change.findIndex((line) => line.startsWith("+"))
  if (index < 0) return
  const line = change[index].slice(1).trim()
  // Refuse continuations, partial bodies, nested declarations and executable setup.
  const body = change.filter((text) => text.startsWith(" ") || text.startsWith("+"))
  const row = body.findIndex((text) => text.startsWith("+"))
  if (row < 1 || !/^ \s*}\s*$/.test(body[row + 1] ?? "")) return
  const start = body.findLastIndex((text, i) => i < row && /^ \s*(?:export\s+)?function\s/.test(text))
  if (start < 0) return
  const before = body.slice(start + 1, row)
  if (
    before.some(
      (text) => !/^ \s*$/.test(text) && !/^ \s*if\s*\([^{};\/]+\)\s+throw\s+new\s+\w+\([^{};\/]*\);?\s*$/.test(text),
    )
  )
    return
  const header = body[start].slice(1)
  const key = signature(header)
  const known = new Set(task.signatures)
  remember(known, reported)
  return expressionEvidence(header, line, reported, key && known.has(key) ? task.examples : undefined)
}

/** Recheck the observed post-format diff on every successful edit. Leave tool errors and structured output intact. */
export function verifyWrite(
  name: string,
  input: unknown,
  result: Tool.NormalizedResult,
  task: Task,
): Tool.NormalizedResult {
  if (!mutations.has(name) || result.content.length !== 1) return result
  const part = result.content[0]
  if (part.type !== "text") return result
  const proof =
    name === "edit" && Predicate.isObject(input) && typeof input.newString === "string"
      ? inspect(result.metadata?.files, input.newString, task)
      : undefined
  const check = proof?.text ?? "Saved. Check against the task. If correct, finish without editing again."
  return { ...result, content: [{ ...part, text: part.text + marker + check }] }
}

/** Summarize only recorded local outcomes. An assistant's assertion alone is not proof of a file change. */
export function verifyWorker(
  messages: readonly SessionMessage.Info[],
  answer: string,
  task: Task,
  child: string,
  brief: string,
) {
  const calls = messages.flatMap((message) =>
    message.type === "assistant"
      ? message.content.filter((part): part is SessionMessage.AssistantTool => part.type === "tool" && !part.executed)
      : [],
  )
  const writes = calls.filter((part) => mutations.has(part.name))
  if (!writes.length) return { output: answer }
  const completed = writes.filter((part) => part.state.status === "completed")
  // The built-in edit rejects identical strings before touching the filesystem.
  // Keep the rejection visible alongside the last substantive write, including any failure.
  const latest = writes.findLast((part) => !emptyEdit(part))
  const summary = ["Worker writes completed " + completed.length + "/" + writes.length + "."]
  if (latest !== writes.at(-1)) summary.push("Identical replacements rejected.")
  let needsReview = false
  if (latest?.state.status !== "completed") {
    summary.push("Last write unconfirmed. Verify state before retrying.")
  } else {
    const evidence = latest.name === "edit" ? inspect(latest.state.metadata?.files, answer, task) : undefined
    needsReview = evidence?.needsReview === true
    summary.push(evidence?.text ?? "Check the reported change. Exact content unverified. Never guess replacement text.")
  }
  // A read-back by the worker is a verification, not a second write. edit will still
  // authorize and check the current on-disk revision before declaring a duplicate.
  const applied =
    latest && writes.length === 1 && WorkerEdit.onlyReadBack(calls, latest)
      ? WorkerEdit.receipt(child, brief, answer, latest, needsReview)
      : undefined
  const output = answer + marker + summary.join(" ")
  return {
    output,
    ...(applied
      ? {
          efpReport: WorkerEdit.reportDigest(
            child,
            applied.digest,
            applied.expressionOnly,
            needsReview,
            output,
            applied.anchor,
          ),
          ...(applied.anchor ? { efpAnchor: applied.anchor } : {}),
          efpApplied: applied.digest,
          efpExpressionOnly: applied.expressionOnly,
          efpNeedsReview: needsReview,
        }
      : {}),
  }
}
