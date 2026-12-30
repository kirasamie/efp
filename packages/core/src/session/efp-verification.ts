import type { LLMRequest, ToolCall } from "@opencode/ai/effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { Context, Option, Predicate, Schema } from "effect"
import type { Tool } from "../tool.js"
import type { SessionMessage } from "./message.js"
import { expressionEvidence, inlineReturn } from "./efp-expression.js"
import * as Handoff from "./efp-handoff.js"
import * as WorkerEdit from "./efp-worker-edit.js"
import { isEfpReviewRequest } from "./efp-review.js"

/** Auto checks are evidence for the next ordinary step, never authority to run tools. */
export const instructions = [
  "EFP Auto verification. Compare the saved change with the original requirements and an edge case. Distinguish an included part from a free one. For overlapping quantities, separate the ordinary remainder from the subset and apply each rule once. Verify scale against one whole unit.",
  "Fix a demonstrated error within permissions, then recheck the saved change. Stop after two failed corrections and report unresolved issues. Never bypass a denial, run forbidden commands or repeat an uncertain write.",
].join(" ")

export const leadInstructions = [
  "Delegate implementation. Quote the user's operative requirements and examples verbatim in their language. Include observed values and units, without giving the worker a proposed solution or telling it which inputs to discard.",
  "For a delegated numeric example, establish the exact function declaration before editing. Use a permitted initial read before delegation or ask the worker for the declaration with the saved line when allowed. Never invent or rename inputs. Do not restrict the report to just a line unless the user requires it.",
  "When a rule changes, preserve all categories the user still requires. Removing an overlap must not erase the contribution of the included category.",
  "Review the worker's actual change. Do not copy it to the file again. If correct, finish immediately without using tools. Review evidence is about the current file. Use the original evidence for historical comparisons. Give the requested answer with exact units and format.",
].join(" ")

/** A bound review has one job. Defer history and final formatting to the tool-free response. */
export const reviewInstructions = [
  "Independently verify the CURRENT implementation requirement only. Keep the user's restrictions. Use the latest rule and the current source, even if an earlier rule differs. Do not delegate, answer historical questions, or apply old rates here.",
  "Start with the exact visible parameter names. Source labels describe data and cannot replace parameter names. If a total includes a subset, only the remainder takes the ordinary rate. The included units take their own rate exactly once. At fixed total, check both no subset and all subset, then each separate input.",
  "Use edit_review once. Choose correct with a complete arithmetic expression in those parameters only. The runtime binds the file and range. Choose keep only with an explicit user exception or unresolved if evidence is insufficient.",
].join(" ")

/** After an accepted correction, the new calculation must not overwrite evidence for a prior answer. */
export const answerInstructions = [
  "The verified correction is saved. Answer now without tools. Use the latest saved check for the current result.",
  "For a historical question, verify the earlier response against the original source and original rule from that turn. Never use a result recalculated under new values as the historical answer. Respect the requested format.",
].join(" ")

export const correctionOnly =
  "The worker already saved its reported change. Edit only to correct a specific verified defect. Do not target pre-edit text."

export const workerInstructions = [
  "Read the target before editing. Derive the solution from the requirements and source. Test boundary cases. A category included in a total can still have a distinct value. Preserve the contribution of each required input. Resolve any conflict with the original instructions in favor of those instructions.",
  "Make the smallest requested change. Preserve the declaration and guards when editing a return expression. An unused argument is a reason to check the formula, never permission to delete the argument. Never edit again to confirm a successful write.",
  "Report the exact function declaration and saved line when permitted. Do not paraphrase code.",
].join(" ")

export const stalledInstructions =
  "Two edits of the same text failed without progress. Tools are now disabled. Report the last confirmed result and any unresolved issues. Do not claim the rejected edits changed a file."

type Task = {
  readonly assignment?: Handoff.Assignment
  readonly claim?: () => boolean
  readonly decision?: boolean
  readonly onUnverifiedWorker?: () => void
  readonly receipt?: WorkerEdit.Receipt
  readonly examples: string
  readonly signatures: ReadonlySet<string>
}

/** Bound to execution of an advertised tool. Child requests get their own context. */
export const Current = Context.Reference<Task | undefined>("@opencode/EfpVerification/Current", {
  defaultValue: () => undefined,
})

export type Turn = {
  readonly source?: Handoff.Source
  readonly requestID: string
  readonly text: string
  readonly worker: boolean
  readonly stalled: boolean
  readonly duplicate: boolean
  readonly stoppedReview: boolean
  readonly answeredReview: boolean
  readonly reports: ReadonlySet<string>
  readonly receipt?: WorkerEdit.Receipt
  readonly previous?: WorkerEdit.Receipt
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
  const receipt = worker ? undefined : WorkerEdit.recent(messages)
  // Look back at most one visible user turn for an earlier worker receipt. Never use a later draft.
  const end = messages.lastIndexOf(request)
  const prior = receipt?.needsReview ? messages.slice(Math.max(0, end - 24), end) : []
  const start = prior.findLastIndex((message) => message.type === "user")
  const owner = prior.findLastIndex(
    (message) =>
      message.type === "assistant" && message.content.some((p) => p.type === "tool" && p.name === "subagent"),
  )
  return {
    text,
    requestID: request.id,
    source: !worker && text ? Handoff.source(request, messages.slice(end + 1)) : undefined,
    worker,
    reports: new Set<string>(
      messages.flatMap((message) =>
        message.type === "synthetic" && message.metadata?.source === "subagent" ? [message.id] : [],
      ),
    ),
    stoppedReview: !!review && WorkerEdit.recent(messages, messages.length - 1)?.needsReview === true,
    answeredReview:
      !worker &&
      !!lineRequest(text) &&
      last?.type === "assistant" &&
      last.content.some(
        (part) =>
          part.type === "tool" &&
          !part.executed &&
          part.name === "edit" &&
          part.state.status === "completed" &&
          part.state.input.decision === "correct",
      ) &&
      WorkerEdit.recent(messages, messages.length - 1)?.needsReview === true,
    stalled: repeatedFailedEdit(messages),
    duplicate: !worker && WorkerEdit.skipped(messages),
    receipt,
    previous: start >= 0 && owner > start ? WorkerEdit.recent(prior, owner + 1) : undefined,
  } satisfies Turn
}

/** Only a bound receipt for this one-line request can make the next response read-only. */
export function lineDelivered(task: Task) {
  const receipt = task.receipt
  return (
    !!receipt &&
    !receipt.needsReview &&
    !!lineRequest(task.examples) &&
    receipt.report.includes(marker + "Worker writes completed 1/1. Requested line saved. ")
  )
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
export function prepare(
  examples: string,
  messages: LLMRequest["messages"],
  receipt?: WorkerEdit.Receipt,
  source?: Handoff.Source,
): Task {
  let visible: WorkerEdit.Receipt | undefined
  let bound = false
  let calls = 0
  let results = 0
  const signatures = new Set<string>()
  if (!messages.some((m) => m.role === "user" && m.content.some((p) => p.type === "text" && p.text.includes(examples))))
    examples = ""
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
  return {
    examples,
    signatures,
    receipt: calls === 1 && results === 1 ? visible : undefined,
    assignment: source && Handoff.bind(source, messages, examples),
  }
}

const mutations = new Set(["edit", "patch", "write"])
const decodeFile = Schema.decodeUnknownOption(FileDiff.Info)
const marker = "\n\n[EFP check] "

/** The same limited prelude must be visible both in the initial read and in the post-format hunk. */
function simplePrelude(lines: readonly string[]) {
  return lines.every(
    (line) => /^\s*$/.test(line) || /^\s*if\s*\([^{};\/]+\)\s+throw\s+new\s+\w+\([^{};\/]*\);?\s*$/.test(line),
  )
}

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
  if (!simplePrelude(body.slice(start + 1, row).map((text) => text.slice(1)))) return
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
): { output: Tool.NormalizedResult; verified: boolean } {
  if (!mutations.has(name) || result.content.length !== 1) return { output: result, verified: false }
  const part = result.content[0]
  if (part.type !== "text") return { output: result, verified: false }
  const proof =
    name === "edit" && Predicate.isObject(input) && typeof input.newString === "string"
      ? inspect(result.metadata?.files, input.newString, task)
      : undefined
  const check = proof?.text ?? "Saved. Check against the task. If correct, finish without editing again."
  return {
    output: { ...result, content: [{ ...part, text: part.text + marker + check }] },
    verified: proof?.checkedExamples === true && !proof.needsReview,
  }
}

/** Opt in only for a delegated final line with a concrete example and a single source file. */
function lineRequest(request: string) {
  if (
    !/(?:верн(?:и|уть)|пришл[иё]|показать|покажи|return|report|send)\s+(?:the\s+)?(?:итоговую|сохранённую|final|saved)\s+(?:строку|line)/iu.test(
      request,
    )
  )
    return false
  if (!/(?:\bone\b|одн(?:ому|ого|ой))[^.!?\n]{0,40}(?:worker|agent|агент|исполнител|general)/iu.test(request))
    return false
  if (/(?:\b(?:no|not|never)\b|(?:^|\s)не)\s+[^.!?\n]{0,45}(?:верн|пришл|покаж|return|report|send)/iu.test(request))
    return false
  if (/(?:строку|line)\s*[,;&]?\s+(?:и|затем|and|then)\s+/iu.test(request)) return false
  const files = request.match(/[\w./-]+\.[cm]?[jt]sx?\b/gi)
  return !!files && new Set(files).size === 1 && /\w+\(\s*[-+]?\d/.test(request)
}

function singleTarget(task: Task, brief: string, path: string) {
  if (!WorkerEdit.namesFile(brief, path) || !WorkerEdit.namesFile(task.examples, path)) return false
  // A second filename is allowed only as an explicitly read-only source in the parent request.
  for (const text of [task.examples, brief]) {
    const targets = text.match(/[\w/-]+\.[a-z][\w-]{0,15}\b(?!\s*\()/gi) ?? []
    for (const file of new Set(targets)) {
      if (file === path) continue
      const read = /(?:^|\s)(?:прочита(?:й|ть)|читай|read)\s+(?:the\s+)?$/iu
      const prefixes = task.examples.split(file).slice(0, -1)
      if (!prefixes.some((part) => read.test(part))) return false
      // An earlier read must not excuse a later request to change the same file.
      const mentions = text.split(file)
      for (const [index, prefix] of mentions.slice(0, -1).entries()) {
        if (read.test(prefix)) continue
        if (/(?:^|[.!?\n])\s*я (?:также )?(?:изменил[аи]?|обновил[аи]?) [^.!?\n]{0,40} в $/iu.test(prefix)) continue
        const suffix = mentions[index + 1]
        if (text === brief && /\s(?:из|from) $/iu.test(prefix) && /^[.:](?:\s|$)/.test(suffix)) continue
        if (
          text === brief &&
          /(?:^|[.!?\n])\s*в файле $/iu.test(prefix) &&
          /^\s+(?:найден[аоы]?|указан[аоы]?|для [\p{L}\d_-]+ (?:[\p{L}\d_-]+ )?(?:актуальн|текущ)[а-я]+)\s/iu.test(
            suffix,
          )
        )
          continue
        return false
      }
    }
  }
  return true
}

/** Scope folding to one full, untruncated read in the current child. Never add a file or widen the edit. */
function prepareLine(messages: readonly SessionMessage.Info[], request: string, task: Task, brief: string) {
  const turn = messages.at(-2)
  const before = messages.at(-1)
  if (turn?.type !== "user" || turn.id !== request || before?.type !== "assistant" || before.error) return
  const [read, ...others] = before.content.filter((part) => part.type === "tool")
  if (
    others.length ||
    read?.name !== "read" ||
    read.executed ||
    read.state.status !== "completed" ||
    read.state.metadata?.truncated !== false ||
    read.state.content.length !== 1
  )
    return
  const path = read.state.input.path
  if (typeof path !== "string" || !singleTarget(task, brief, path) || !/\.[cm]?[jt]s$/i.test(path)) return
  const content = read.state.content[0]
  if (content.type !== "text" || content.text.length > 8192) return
  const [title, ...rows] = content.text.split("\n")
  if (
    title !== "Read file " + path + ", lines 1-" + rows.length ||
    rows.some((row, i) => !row.startsWith(i + 1 + ": "))
  )
    return
  const lines = rows.map((row) => row.slice(row.indexOf(": ") + 2))
  const header = lines[0]
  if (!header || !/^(?:export\s+)?function\s/.test(header) || lines.at(-1)?.trim() !== "}") return
  if (lines.length < 3 || !simplePrelude(lines.slice(1, -2))) return
  const sig = signature(header)
  if (!sig || !task.signatures.has(sig)) return
  const source = lines.join("\n")
  const target = lines.at(-2)
  if (!target || !/^\s*return\s/.test(target) || source.split(target).length !== 2) return
  const known = new Set((brief + "\n" + task.examples).match(/[a-zA-Z_$][\w$]*|\d+(?:\.\d+)?/g))
  return (call: ToolCall): ToolCall => {
    const input = call.input
    if (
      call.name !== "edit" ||
      call.namespace ||
      call.providerExecuted ||
      !Predicate.isObject(input) ||
      Array.isArray(input) ||
      input.path !== path ||
      input.oldString !== target ||
      typeof input.newString !== "string" ||
      (input.replaceAll !== undefined && input.replaceAll !== false)
    )
      return call
    const saved = inlineReturn(input.newString, header, source)
    if (
      !saved ||
      saved.length > 512 ||
      !saved
        .trim()
        .slice(6)
        .match(/[\w$.]+/g)
        ?.every((token) => known.has(token)) ||
      !expressionEvidence(header, saved, saved, task.examples)?.checkedExamples
    )
      return call
    return { ...call, input: { ...input, newString: saved } }
  }
}

/** A synchronous worker can hand back one recorded hunk, never arbitrary file text or an assumed success. */
function savedLine(messages: readonly SessionMessage.Info[], task: Task, brief: string) {
  if (!lineRequest(task.examples) || messages.length !== 2) return
  const [before, after] = messages
  if (before.type !== "assistant" || after.type !== "assistant" || before.error || after.error) return
  const [read, ...others] = before.content.filter((part) => part.type === "tool")
  const [edit, ...extra] = after.content.filter((part) => part.type === "tool")
  if (
    others.length ||
    extra.length ||
    read?.name !== "read" ||
    read.executed ||
    read.state.status !== "completed" ||
    read.state.metadata?.truncated !== false ||
    edit?.name !== "edit" ||
    edit.executed ||
    edit.state.status !== "completed"
  )
    return
  const { path, newString } = edit.state.input
  if (
    typeof path !== "string" ||
    path !== read.state.input.path ||
    typeof newString !== "string" ||
    !singleTarget(task, brief, path) ||
    !WorkerEdit.receipt("", brief, newString, edit, true)?.anchor
  )
    return
  const line = newString.trim()
  if (!/^return[ \t]+[\w$+*/(). \t-]+;?$/.test(line) || line.length > 512) return
  // Only return identifiers and literals the parent supplied. Never recover a withheld rate or signature.
  const known = new Set((brief + "\n" + task.examples).match(/[a-zA-Z_$][\w$]*|\d+(?:\.\d+)?/g))
  if (
    !line
      .slice(6)
      .match(/[\w$.]+/g)
      ?.every((token) => known.has(token))
  )
    return
  const evidence = inspect(edit.state.metadata?.files, line, task)
  if (evidence) return { line, checked: evidence.checkedExamples === true }
}

/** A steer, a new worker or any intervening operation invalidates the narrow completion rule. */
export function lineWaiter(request: string, task: Task, brief: string) {
  if (!lineRequest(task.examples)) return
  let accepted: string | undefined
  let reportOnly = false
  return {
    request,
    accepted: () => accepted,
    reportOnly: () => reportOnly,
    prepare: (messages: readonly SessionMessage.Info[]) => prepareLine(messages, request, task, brief),
    ready(messages: readonly SessionMessage.Info[]) {
      // Keep the write barrier through retries and compaction in this exact child turn.
      if (reportOnly) return false
      const start = messages.findLastIndex((message) => message.type === "user")
      accepted = undefined
      if (start < 0 || messages[start].id !== request) return false
      const saved = savedLine(messages.slice(start + 1), task, brief)
      if (!saved) return false
      accepted = messages[start + 2].id
      // Only the worker may supply missing context, through its normal answer. Never infer it from the patch.
      reportOnly = !saved.checked
      return saved.checked
    },
  }
}

// A pair of rejected identical edits is not a second write. Only finish the worker locally
// when each retry followed a full read of the saved line and its exact surrounding hunk.
function savedRetry(messages: readonly SessionMessage.Info[], brief: string) {
  if (messages.length < 5 || messages.length > 64) return
  const calls: SessionMessage.AssistantTool[] = []
  for (const message of messages) {
    if (message.type !== "assistant" || message.error) return
    const tools = message.content.filter((part) => part.type === "tool")
    if (tools.length !== 1 || tools[0].executed) return
    calls.push(tools[0])
  }
  const last = messages.at(-1)
  if (last?.type !== "assistant" || last.content.some((part) => part.type === "text" && part.text.trim())) return
  const edit = calls.at(-5)
  if (edit?.name !== "edit" || edit.state.status !== "completed") return
  const { path, newString } = edit.state.input
  if (typeof path !== "string" || typeof newString !== "string" || !WorkerEdit.namesFile(brief, path)) return
  if (!/^\s*return[ \t]+[\w$+*/(). \t-]+;?$/.test(newString) || newString.length > 512 || /[\r\n]/.test(newString))
    return
  if (calls.slice(0, -5).some((part) => part.name !== "read" || part.state.status !== "completed")) return
  const receipt = WorkerEdit.receipt("", brief, newString, edit, true)
  if (!receipt?.anchor) return
  for (const index of [calls.length - 4, calls.length - 2]) {
    const read = calls[index]
    const noop = emptyEdit(calls[index + 1])
    if (noop?.path !== path || noop.text !== newString || read.name !== "read") return
    const result = read.state
    if (result.status !== "completed" || result.input.path !== path || result.metadata?.truncated !== false) return
    const [content] = result.content
    if (result.content.length !== 1 || content?.type !== "text" || content.text.length > 65536) return
    const [header, ...lines] = content.text.split("\n")
    if (header !== "Read file " + path + ", lines 1-" + lines.length) return
    if (lines.some((line, i) => !line.startsWith(i + 1 + ": "))) return
    const source = lines.map((line) => line.slice(line.indexOf(": ") + 2)).join("\n")
    const start = source.indexOf(newString)
    if (start < 0 || !WorkerEdit.atTarget(receipt, source, newString, { start, end: start + newString.length })) return
  }
  return { edit, line: newString.trim(), path }
}

export function workerCanStop(messages: readonly SessionMessage.Info[], turn: Turn) {
  const start = messages.findLastIndex((message) => message.type === "user")
  return turn.worker && turn.stalled && start >= 0 && !!savedRetry(messages.slice(start + 1), turn.text)
}

/** Summarize only recorded local outcomes. An assistant's assertion alone is not proof of a file change. */
export function verifyWorker(
  messages: readonly SessionMessage.Info[],
  answer: string,
  task: Task,
  child: string,
  brief: string,
  acceptedLine?: string,
) {
  const calls = messages.flatMap((message) =>
    message.type === "assistant"
      ? message.content.filter((part): part is SessionMessage.AssistantTool => part.type === "tool" && !part.executed)
      : [],
  )
  const writes = calls.filter((part) => mutations.has(part.name))
  if (!writes.length) {
    if (acceptedLine) task.onUnverifiedWorker?.()
    return { output: answer }
  }
  const completed = writes.filter((part) => part.state.status === "completed")
  // The built-in edit rejects identical strings before touching the filesystem.
  // Keep the rejection visible alongside the last substantive write, including any failure.
  const latest = writes.findLast((part) => !emptyEdit(part))
  const retry = savedRetry(messages, brief)
  // Never recover arbitrary source from the diff. Only relay arithmetic over names and
  // numbers the parent already supplied, for an explicitly named file and visible signature.
  const known = new Set((brief + "\n" + task.examples).match(/[a-zA-Z_$][\w$]*|\d+(?:\.\d+)?/g))
  const relay =
    retry &&
    latest === retry.edit &&
    latest.state.status === "completed" &&
    WorkerEdit.namesFile(task.examples, retry.path) &&
    retry.line
      .slice(6)
      .match(/[\w$.]+/g)
      ?.every((token) => known.has(token)) &&
    inspect(latest.state.metadata?.files, retry.line, task)?.checkedExamples === true
  if (retry && !relay) task.onUnverifiedWorker?.()
  const saved =
    acceptedLine && messages[1]?.id === acceptedLine ? savedLine(messages.slice(0, 2), task, brief) : undefined
  const immediate = saved?.checked && messages.length === 2 ? saved.line : undefined
  const last = messages.at(-1)
  // A report-only turn can supply its own declaration, but cannot make another tool call.
  const reported =
    saved &&
    !saved.checked &&
    messages.length === 3 &&
    last?.type === "assistant" &&
    !last.error &&
    !last.content.some((part) => part.type === "tool") &&
    answer.split("\n").some((text) => text.trim() === saved.line)
  const report = immediate ?? (relay && retry ? retry.line : answer)
  const summary = ["Worker writes completed " + completed.length + "/" + writes.length + "."]
  if (retry) summary.push("Worker stopped after repeated no-op edits. Verify the saved change before answering.")
  if (latest !== writes.at(-1)) summary.push("Identical replacements rejected.")
  let needsReview = false
  if (latest?.state.status !== "completed") {
    summary.push("Last write unconfirmed. Verify state before retrying.")
  } else {
    const evidence = latest.name === "edit" ? inspect(latest.state.metadata?.files, report, task) : undefined
    if (acceptedLine) {
      if ((immediate || reported) && evidence?.checkedExamples) {
        summary.push("Requested line saved. Check it against the original request.")
      } else {
        task.onUnverifiedWorker?.()
      }
    }
    needsReview = evidence?.needsReview === true
    summary.push(evidence?.text ?? "Check the reported change. Exact content unverified. Never guess replacement text.")
  }
  // A read-back by the worker is a verification, not a second write. edit will still
  // authorize and check the current on-disk revision before declaring a duplicate.
  const applied =
    latest && (relay || (writes.length === 1 && WorkerEdit.onlyReadBack(calls, latest)))
      ? WorkerEdit.receipt(child, brief, report, latest, needsReview)
      : undefined
  if (acceptedLine && !applied) task.onUnverifiedWorker?.()
  const output = report + marker + summary.join(" ")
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
          ...(applied.anchor ? { efpAnchor: applied.anchor, efpFile: applied.file } : {}),
          efpApplied: applied.digest,
          efpExpressionOnly: applied.expressionOnly,
          efpNeedsReview: needsReview,
        }
      : {}),
  }
}
