import { FileDiff } from "@opencode/schema/file-diff"
import { Option, Schema } from "effect"
import { createHash } from "node:crypto"
import { reportedValue } from "./efp-expression.js"
import type { SessionMessage } from "./message.js"

// An immediate duplicate can only be refused. A receipt never grants access or certifies current disk state.
export const duplicateNotice =
  "No match for the old text. The worker's reported replacement is already in this file. No duplicate was written. Verify the result and answer."

export const duplicateInstructions =
  "The last edit repeated a worker result and was skipped. Tools are now disabled. Check the already reported change and give the requested final answer. Mention any unresolved issue."

export type Receipt = {
  readonly child: string
  readonly digest: string
  readonly expressionOnly: boolean
  readonly anchor?: string
  readonly callID: string
  readonly messageID: string
  readonly file?: string
  readonly report: string
  readonly needsReview: boolean
}

const decode = Schema.decodeUnknownOption(FileDiff.Info)
const fingerprint = (child: string, path: string, line: string) =>
  createHash("sha256")
    .update(JSON.stringify([child, path, line]))
    .digest("hex")

/** Reject stale metadata when an execute.after hook rewrites the worker text. */
export function reportDigest(
  child: string,
  digest: string,
  expressionOnly: boolean,
  needsReview: boolean,
  report: string,
  location?: string,
) {
  return createHash("sha256")
    .update(JSON.stringify([child, digest, expressionOnly, needsReview, report, location]))
    .digest("hex")
}

/** Bind the unchanged hunk, including indentation and physical position, without publishing any source. */
function anchor(lines: readonly string[], index: number, row: number) {
  if (index < 1 || index + 1 >= lines.length || !Number.isSafeInteger(row) || row < 2) return
  return createHash("sha256")
    .update(JSON.stringify([row, lines.slice(index - 1, index + 2)]))
    .digest("hex")
}

function hunkAnchor(patch: string) {
  const [header, ...rest] = patch.split("\n")
  const start = /^-\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header)
  if (!start) return
  const lines = rest.filter((s) => s.startsWith(" ") || s.startsWith("+"))
  const index = lines.findIndex((s) => s.startsWith("+"))
  return anchor(
    lines.map((s) => s.slice(1).replace(/\r$/, "")),
    index,
    Number(start[1]) + index,
  )
}

/** Called after authorization on the very snapshot used to compute the preview. */
export function atTarget(
  receipt: Pick<Receipt, "anchor" | "expressionOnly">,
  source: string,
  old: string,
  match: { start: number; end: number },
) {
  if (!receipt.anchor || source.slice(match.start, match.end) !== old) return false
  const text = old.trim()
  // Expression-only edits must preserve both delimiters of the return statement.
  if (receipt.expressionOnly && old !== text) return false
  const at = source.indexOf(text)
  if (!text || at < 0 || at !== source.lastIndexOf(text) || at !== match.start + old.length - old.trimStart().length)
    return false
  const lines = source.split(/\r?\n/)
  const index = source.slice(0, at).split("\n").length - 1
  const line = lines[index]?.trim()
  if (!line || (receipt.expressionOnly ? reportedValue(line, text) !== text : line !== text)) return false
  return anchor(lines, index, index + 1) === receipt.anchor
}

/** Bind only a verbatim, single replacement that the worker reported, in a file named in the brief. */
export function receipt(
  child: string,
  brief: string,
  answer: string,
  tool: SessionMessage.AssistantTool,
  needsReview: boolean,
) {
  if (tool.executed || tool.name !== "edit" || tool.state.status !== "completed") return
  const files = tool.state.metadata?.files
  if (!Array.isArray(files) || files.length !== 1) return
  const decoded = decode(files[0])
  if (Option.isNone(decoded)) return
  const file = decoded.value
  const { path, newString, replaceAll } = tool.state.input
  if (typeof path !== "string" || path !== file.file || !brief.includes(path) || replaceAll === true) return
  if (typeof newString !== "string" || newString.length > 1024 || /[\r\n]/.test(newString)) return
  const line = newString.trim()
  const exact = answer.split("\n").some((text) => text.trim() === line)
  const target = exact ? line : needsReview ? reportedValue(line, answer) : undefined
  if (!target || target.length < 20) return
  if (file.more || file.additions !== 1 || file.deletions !== 1 || file.patch.length > 16384) return
  const hunk = file.patch.split("\n@@ ")
  if (hunk.length !== 2 || !hunk[1].split("\n").some((part) => part.startsWith("+") && part.slice(1).trim() === line))
    return
  return {
    file: path,
    digest: fingerprint(child, path, target),
    expressionOnly: !exact,
    anchor: needsReview ? hunkAnchor(hunk[1]) : undefined,
  }
}

export function onlyReadBack(calls: readonly SessionMessage.AssistantTool[], edit: SessionMessage.AssistantTool) {
  if (edit.state.status !== "completed") return false
  const path = edit.state.input.path
  const index = calls.indexOf(edit)
  return (
    index !== -1 &&
    calls
      .slice(index + 1)
      .every(
        (part) =>
          !part.executed && part.name === "read" && part.state.status === "completed" && part.state.input.path === path,
      )
  )
}

function oneTool(message: SessionMessage.Info | undefined) {
  if (message?.type !== "assistant" || message.error) return
  const calls = message.content.filter((part) => part.type === "tool")
  if (calls.length === 1 && !calls[0].executed) return calls[0]
}

/** No scanning past a steer, another operation, a different child or a changed turn. */
export function recent(messages: readonly SessionMessage.Info[], end = messages.length): Receipt | undefined {
  const last = messages[end - 1]
  const notice = last?.type === "synthetic" ? last.metadata : undefined
  const owner = notice ? messages[end - 2] : last
  if (owner?.type !== "assistant") return
  const tool = oneTool(owner)
  if (tool?.name !== "subagent" || tool.state.status !== "completed") return
  const data = tool.state.metadata
  if (data?.status !== "completed" || data.truncated === true) return
  const child = data.sessionID
  const digest = data.efpApplied
  if (typeof child !== "string" || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return
  if (notice && (notice.source !== "subagent" || notice.childID !== child || notice.state !== "completed")) return
  const [part] = tool.state.content
  if (tool.state.content.length !== 1 || part?.type !== "text" || !part.text || part.text.length > 16384) return
  const expressionOnly = data.efpExpressionOnly === true
  const needsReview = data.efpNeedsReview === true
  const anchor = typeof data.efpAnchor === "string" ? data.efpAnchor : undefined
  if (data.efpReport !== reportDigest(child, digest, expressionOnly, needsReview, part.text, anchor)) return
  const file = typeof data.efpFile === "string" && data.efpFile.length <= 2048 ? data.efpFile : undefined
  return {
    child,
    digest,
    expressionOnly,
    anchor,
    file,
    messageID: owner.id,
    callID: tool.id,
    report: part.text,
    needsReview,
  }
}

export function matches(receipt: Receipt, path: string, target: string) {
  return (
    target.length <= 1024 &&
    !/[\r\n]/.test(target) &&
    fingerprint(receipt.child, path, target.trim()) === receipt.digest
  )
}

/** A suffix of another path does not identify a file in the user's request. */
export function namesFile(request: string, path: string) {
  if (!path || path.trim() !== path || /[\u0000-\u001f]/.test(path)) return false
  // Quoted names may contain whitespace. Never treat a word inside them as a separate path.
  const tokens = /"([^"\r\n]*)"|'([^'\r\n]*)'|\x60([^\x60\r\n]*)\x60|«([^»\r\n]*)»|[^\s"'\x60«»]+/g
  for (const match of request.matchAll(tokens)) {
    const quoted = match[1] ?? match[2] ?? match[3] ?? match[4]
    if (quoted !== undefined) {
      if (quoted === path) return true
      continue
    }
    const token = match[0].replace(/^[([]/, "").replace(/[\])?!,:;.]+$/, "")
    if (token === path) return true
  }
  return false
}

/** Recover only a target already visible in the reviewed answer, with the original child and file. */
export function target(receipt: Receipt, request: string) {
  const path = receipt.file
  if (!receipt.needsReview || !receipt.anchor || !path || !namesFile(request, path)) return
  const at = receipt.report.lastIndexOf("\n\n[EFP check] ")
  if (at < 1) return
  const answer = receipt.report.slice(0, at).trim()
  const candidates = receipt.expressionOnly
    ? [answer.startsWith("`") && answer.endsWith("`") ? answer.slice(1, -1) : answer]
    : answer
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => /^return[ \t]/.test(s))
  if (candidates.length !== 1 || !matches(receipt, path, candidates[0])) return
  return { path, oldString: candidates[0], expressionOnly: receipt.expressionOnly }
}

export function repeats(
  receipt: Receipt | undefined,
  input: { path: string; newString: string; replaceAll?: boolean },
) {
  // A reported expression never certifies a whole-line replacement.
  return !!receipt && !receipt.expressionOnly && !input.replaceAll && matches(receipt, input.path, input.newString)
}

/** Called only when the old text is absent and the caller may read this file. */
export function hasLine(source: string, replacement: string) {
  const line = replacement.trim()
  const at = source.indexOf(line)
  if (at < 0 || source.indexOf(line, at + 1) !== -1) return false
  const start = source.lastIndexOf("\n", at) + 1
  const end = source.indexOf("\n", at)
  return source.slice(start, end === -1 ? source.length : end).trim() === line
}

export function skipped(messages: readonly SessionMessage.Info[]) {
  const last = oneTool(messages.at(-1))
  if (last?.name !== "edit" || last.state.status !== "error" || last.state.error.type !== "tool.execution") return false
  if (last.state.error.message !== duplicateNotice) return false
  const { path, newString, replaceAll } = last.state.input
  if (typeof path !== "string" || typeof newString !== "string" || replaceAll === true) return false
  return repeats(recent(messages, messages.length - 1), { path, newString })
}
