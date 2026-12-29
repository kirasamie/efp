import { AssistantMessage, type LLMRequest, type ToolCall } from "@opencode/ai/effect"
import { Predicate } from "effect"
import { expressionEvidence, numericReplacement } from "./efp-expression.js"
import { matches, target, type Receipt } from "./efp-worker-edit.js"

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
  "Resolve the discrepancy in the LAST saved return expression. The file and range are already bound. Derive a replacement independently from the latest user rules and source values. Treat older assistant claims as unverified. Only correct requests a write."

export const inputSchema = {
  type: "object",
  properties: {
    check: {
      type: "string",
      description:
        "State the applicable rule and the expected value at a boundary. If the subset fills the entire total, which rate applies?",
    },
    decision: {
      type: "string",
      enum: ["correct", "keep", "unresolved"],
      description:
        "Correct a defect, keep only for an explicit exception in the original request, or report insufficient evidence.",
    },
    expression: {
      type: "string",
      description:
        "For correct, supply a NEW arithmetic expression with the required inputs, units and current values. No return keyword, path, semicolon or markup. For keep or unresolved use an empty string.",
    },
    exception: {
      type: "string",
      description: "For keep, quote the exact user instruction to ignore this input.",
    },
  },
  required: ["check", "decision", "expression"],
  additionalProperties: false,
}

/** Only names from a unique, already visible function signature can enter this instruction. */
function declaration(receipt: Receipt, signatures: ReadonlySet<string>) {
  const note = receipt.report.slice(receipt.report.lastIndexOf("\n\n[EFP check] "))
  const match =
    /Static return expression only\. (?:Review unused argument positions ([0-9,]+)\. )?([A-Za-z_$][\w$]*)\(/.exec(note)
  if (!match) return
  const [signature, other] = [...signatures].filter((s) => s.startsWith(match[2] + "("))
  if (!signature || other) return
  const params = signature.slice(match[2].length + 1, -1).split(",")
  if (params.length > 8 || !params.every((p) => /^[A-Za-z_$][\w$]{0,80}$/.test(p))) return
  const missing = match[1] ? match[1].split(",").map((n) => params[Number(n) - 1]) : []
  if (missing.some((v) => !v)) return
  return { signature, missing }
}

export function describe(receipt: Receipt, signatures: ReadonlySet<string>) {
  const info = declaration(receipt, signatures)
  if (!info?.missing.length) return description
  return (
    description +
    " Visible signature: " +
    info.signature +
    ". Current expression ignores: " +
    info.missing.join(", ") +
    "."
  )
}

const reportedFields = new Set(["check", "decision", "exception", "path", "oldString", "newString"])

export type Binding = {
  readonly target?: ReturnType<typeof target>
}

/** Only an arithmetic expression comes from the model. The checked receipt supplies the rest. */
export function bind(binding: Binding, call: ToolCall): ToolCall {
  const x = call.input
  const invalidCall = { ...call, name: "edit", input: {} }
  if (
    call.name !== wireName ||
    call.namespace ||
    call.providerExecuted ||
    !Predicate.isObject(x) ||
    Array.isArray(x) ||
    Object.keys(x).some((key) => !Object.hasOwn(inputSchema.properties, key)) ||
    typeof x.expression !== "string" ||
    (x.exception !== undefined && typeof x.exception !== "string")
  )
    return invalidCall
  const fields = {
    decision: x.decision,
    check: x.check,
    ...(x.exception === undefined ? {} : { exception: x.exception }),
  }
  if (x.decision !== "correct") return x.expression === "" ? { ...invalidCall, input: fields } : invalidCall
  if (!binding.target || !numericReplacement(x.expression, true) || x.expression.includes(";")) return invalidCall
  const { path, oldString, expressionOnly } = binding.target
  const expression = x.expression.trim()
  const newString = expressionOnly ? expression : "return " + expression + (oldString.endsWith(";") ? ";" : "")
  return { ...invalidCall, input: { ...fields, path, oldString, newString } }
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
    Object.keys(x).some((key) => !reportedFields.has(key)) ||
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
  const before = target(receipt, request)
  if (!before || path !== before.path || oldString !== before.oldString) return { error: invalid }
  const info = declaration(receipt, signatures)
  if (!info) return { error: invalid }
  const line = receipt.expressionOnly ? "return " + newString : newString
  const proof = expressionEvidence("function " + info.signature + " {", line, newString, request)
  if (!proof?.checkedExamples || proof.needsReview) return { error: invalid }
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
