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
  readonly callID: string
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
) {
  return createHash("sha256")
    .update(JSON.stringify([child, digest, expressionOnly, needsReview, report]))
    .digest("hex")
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
  return { digest: fingerprint(child, path, target), expressionOnly: !exact }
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
  const tool = oneTool(notice ? messages[end - 2] : last)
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
  if (data.efpReport !== reportDigest(child, digest, expressionOnly, needsReview, part.text)) return
  return { child, digest, expressionOnly, callID: tool.id, report: part.text, needsReview }
}

export function repeats(
  receipt: Receipt | undefined,
  input: { path: string; newString: string; replaceAll?: boolean },
) {
  // A reported expression never certifies a whole-line replacement.
  if (
    !receipt ||
    receipt.expressionOnly ||
    input.replaceAll ||
    input.newString.length > 1024 ||
    /[\r\n]/.test(input.newString)
  )
    return false
  return fingerprint(receipt.child, input.path, input.newString.trim()) === receipt.digest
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
