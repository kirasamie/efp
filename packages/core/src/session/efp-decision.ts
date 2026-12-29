import { AssistantMessage, type LLMRequest, type ToolCall } from "@opencode/ai/effect"
import { Predicate } from "effect"
import { numericReplacement } from "./efp-expression.js"
import { matches, type Receipt } from "./efp-worker-edit.js"

/** A wire name disambiguates this one request from ordinary edits in the history. */
export const wireName = "edit_review"
const omitted =
  "Unverified delegation omitted for independent review. Use the original user request and observed source data."

/** Omit the lead's proposed solution only from this review, never from the stored turn. */
export function independentView(messages: LLMRequest["messages"], receipt: Receipt, request: string) {
  if (!request) return messages
  const from = messages.findLastIndex(
    (message) => message.role === "user" && message.content.some((p) => p.type === "text" && p.text.includes(request)),
  )
  if (from < 0) return messages
  const index = messages.findLastIndex((message) => message.role === "assistant")
  const message = messages[index]
  if (index <= from || message.role !== "assistant" || message.id !== receipt.messageID || message.providerMetadata)
    return messages
  const calls = message.content.filter((part) => part.type === "tool-call")
  if (calls.length !== 1) return messages
  const call = calls[0]
  if (
    call.name !== "subagent" ||
    call.id !== receipt.callID ||
    call.providerExecuted ||
    call.namespace ||
    call.providerMetadata
  )
    return messages
  const input = call.input
  if (!Predicate.isObject(input) || Array.isArray(input) || typeof input.prompt !== "string") return messages
  const content = message.content.map((part) =>
    part === call
      ? {
          ...call,
          input: {
            ...input,
            prompt: omitted,
            ...(typeof input.description === "string" ? { description: omitted } : {}),
          },
        }
      : part,
  )
  return messages.map((entry, i) => (i === index ? new AssistantMessage({ ...message, content }) : entry))
}

/** One conditional edit, with an explicit way to abstain. No new tool or file authority. */
export const description =
  "Review the discrepancy independently as a conditional edit. First state check with the expected boundary value, then decision. Choose correct when a required contribution was omitted or the result is wrong. Supply the original path, the exact oldString and corrected newString in that same call. Choose keep only with the user's explicit exception. Choose unresolved if evidence is missing. Only correct requests a write."

export const inputSchema = {
  type: "object",
  properties: {
    check: {
      type: "string",
      description:
        "State the applicable source rule and one boundary result independently of the worker brief. When a separately valued subset fills the whole, which value applies?",
    },
    decision: {
      type: "string",
      enum: ["correct", "keep", "unresolved"],
      description:
        "Correct an actual defect. Keep requires an explicit exception in the original user request. A component included in a total still retains its own rate.",
    },
    exception: {
      type: "string",
      description: "For keep only, quote the exact user instruction to ignore this input.",
    },
    path: {
      type: "string",
      description: "For correct only, the file already edited by the worker.",
    },
    oldString: {
      type: "string",
      description: "For correct only, the exact reported statement or complete expression, without markup.",
    },
    newString: {
      type: "string",
      description:
        "For correct only, its corrected single-line replacement with all required inputs, using the same scope and units.",
    },
  },
  required: ["check", "decision"],
  additionalProperties: false,
}

export const invalid = "Verification incomplete. No correction applied. Report the unresolved discrepancy."
export const kept = "No edit applied. Explain why the user's explicit exception permits this behavior."
export const unresolved = "No edit applied. Report the unresolved discrepancy without claiming success."

/** A random substring or a model's own brief cannot justify an omission. */
export function exception(receipt: Receipt, request: string, signatures: ReadonlySet<string>, quote: unknown) {
  if (typeof quote !== "string" || quote.length > 200 || !request) return false
  const note = receipt.report.slice(receipt.report.lastIndexOf("\n\n[EFP check] "))
  if (note.includes(", mismatch)")) return false
  const missing = /Review unused argument positions (\d+)\. ([A-Za-z_$][\w$]*)\(/.exec(note)
  if (!missing) return false
  const candidates = [...signatures].filter((s) => s.startsWith(missing[2] + "("))
  if (candidates.length !== 1) return false
  const arg = candidates[0].slice(missing[2].length + 1, -1).split(",")[Number(missing[1]) - 1]
  const instruction =
    /^(?:ignore|do not use|не учитывай|не учитывать|игнорируй)[ \t]+[\x60"']?([a-zA-Z_$][\w$]*)[\x60"']?$/i.exec(
      quote.trim(),
    )
  return !!instruction && instruction[1] === arg && request.split(/[.\r\n]+/).some((s) => s.trim() === quote.trim())
}

export function decide(receipt: Receipt, request: string, signatures: ReadonlySet<string>, call: ToolCall) {
  const x = call.input
  if (call.name !== "edit" || call.providerExecuted || call.namespace || !Predicate.isObject(x) || Array.isArray(x))
    return { error: invalid }
  if (
    Object.keys(x).some((key) => !Object.hasOwn(inputSchema.properties, key)) ||
    typeof x.check !== "string" ||
    x.check.trim().length < 5 ||
    x.check.length > 1024
  )
    return { error: invalid }
  if (x.decision === "unresolved") return { error: unresolved }
  if (x.decision === "keep") return { error: exception(receipt, request, signatures, x.exception) ? kept : unresolved }
  const { path, oldString, newString } = x
  if (
    x.decision !== "correct" ||
    typeof path !== "string" ||
    typeof oldString !== "string" ||
    typeof newString !== "string" ||
    !matches(receipt, path, oldString) ||
    newString.trim() === oldString.trim() ||
    !numericReplacement(newString, receipt.expressionOnly)
  )
    return { error: invalid }
  // Capture primitive values before the hook can mutate its input.
  const allowed = (name: string, value: unknown) =>
    name === "edit" &&
    Predicate.isObject(value) &&
    !Array.isArray(value) &&
    Object.keys(value).length === 3 &&
    value.path === path &&
    value.oldString === oldString &&
    value.newString === newString
  return { input: { path, oldString, newString }, allowed }
}
