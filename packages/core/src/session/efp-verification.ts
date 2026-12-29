import type { LLMRequest } from "@opencode/ai/effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { Context, Option, Predicate, Schema } from "effect"
import type { Tool } from "../tool.js"
import type { SessionMessage } from "./message.js"
import { expressionEvidence } from "./efp-expression.js"
import { isEfpReviewRequest } from "./efp-review.js"

/** Auto checks are evidence for the next ordinary step, never authority to run tools. */
export const instructions = [
  "EFP Auto verification. Before delegating, preserve exact constraints, units and changed assumptions. Include relevant example calls. For formulas, share the signature and the exact changed line if permitted.",
  "Check every change against the user's actual requirements before finishing. Verify independently with the smallest permitted check and an edge case. Check scale, overlap and omitted inputs.",
  "If wrong, correct the specific issue within the existing permissions and recheck. Stop after two failed corrections and report what is unresolved. Never bypass a denial, run forbidden commands or repeat an uncertain write.",
  "Use the measured values for the corresponding versions. Do not copy previous claims. Respect the requested response format.",
].join(" ")

type Task = { readonly examples: string; readonly signatures: ReadonlySet<string> }

/** Bound to execution of an advertised tool. Child requests get their own context. */
export const Current = Context.Reference<Task | undefined>("@opencode/EfpVerification/Current", {
  defaultValue: () => undefined,
})

/** A steer without its own pin cannot re-enable corrections on a review. Unmarked legacy workers abstain. */
export function taskFor(messages: readonly SessionMessage.Info[]) {
  const request = messages.findLast((message) => message.type === "user")
  if (!request?.efpModelPin?.autoEffort || request.text.length > 16384) return
  const role = request.metadata?.efpAutoReview
  if (role === true || (request.efpModelPin.autoWorker && role !== false)) return
  if (isEfpReviewRequest(request.text, request.metadata?.displayText) || isEfpReviewRequest(request.text)) return
  return request.text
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
export function prepare(examples: string, messages: LLMRequest["messages"]): Task {
  const signatures = new Set<string>()
  remember(signatures, examples)
  for (const message of messages.slice(-24)) {
    if (message.role !== "tool") continue
    for (const part of message.content) {
      if (part.name !== "read" && part.name !== "subagent") continue
      if (part.result.type === "text" && typeof part.result.value === "string") remember(signatures, part.result.value)
    }
  }
  return { examples, signatures }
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
  if (!/^return\s/.test(line)) return
  // Only compute from an expression the receiving model already knows. Never forward a private diff.
  const normalize = (text: string) => text.trim().replace(/;$/, "").replace(/\s+/g, " ")
  if (!reported.split("\n").some((text) => normalize(text) === normalize(line))) return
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
  if (key && known.has(key)) return expressionEvidence(header, line, task.examples)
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
  const check = proof ?? "Write completed. Validate the latest change against the task before reporting success."
  return { ...result, content: [{ ...part, text: part.text + marker + check }] }
}

/** Summarize only recorded local outcomes. An assistant's assertion alone is not proof of a file change. */
export function verifyWorker(messages: readonly SessionMessage.Info[], answer: string, task: Task) {
  const calls = messages.flatMap((message) =>
    message.type === "assistant" ? message.content.filter((part) => part.type === "tool" && !part.executed) : [],
  )
  const writes = calls.filter((part) => part.type === "tool" && mutations.has(part.name))
  if (!writes.length) return answer
  const completed = writes.filter((part) => part.type === "tool" && part.state.status === "completed")
  const latest = writes.at(-1)
  const summary = ["Worker writes completed " + completed.length + "/" + writes.length + "."]
  if (latest?.type !== "tool" || latest.state.status !== "completed") {
    summary.push("Last write unconfirmed. Verify state before retrying.")
  } else {
    const evidence = latest.name === "edit" ? inspect(latest.state.metadata?.files, answer, task) : undefined
    summary.push(evidence ?? "Verify the result independently. A completed write does not establish correctness.")
  }
  return answer + marker + summary.join(" ")
}
