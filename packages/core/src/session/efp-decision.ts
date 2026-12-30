import { AssistantMessage, ToolMessage, type LLMRequest, type ToolCall } from "@opencode/ai/effect"
import { Predicate } from "effect"
import { expressionEvidence, numericReplacement } from "./efp-expression.js"
import { rateEvidence, rateExamples, type Rates } from "./efp-rate-evidence.js"
import { matches, target, type Receipt } from "./efp-worker-edit.js"

/** A wire name disambiguates this one request from ordinary edits in the history. */
export const wireName = "edit_review"

/**
 * Independent proposal, for this request only. Keep the user's constraints and
 * the complete read pairs from this turn. Never reuse an assistant's draft or
 * the synthetic copy of the worker result as evidence of the intended behavior.
 */
export function independentView(
  messages: LLMRequest["messages"],
  request: string,
  requestID: string,
  reports: ReadonlySet<string>,
) {
  const from = messages.findLastIndex(
    (message) =>
      message.role === "user" &&
      message.id === requestID &&
      request.length > 0 &&
      message.content.some((p) => p.type === "text" && p.text.includes(request)),
  )
  const view: LLMRequest["messages"][number][] = []
  const pending = new Set<string>()
  let complete = from >= 0
  for (const [i, message] of messages.entries()) {
    if (message.role !== "tool" && pending.size) {
      complete = false
      pending.clear()
    }
    if (message.role === "system" || message.role === "user") {
      if (message.role !== "user" || !message.id || !reports.has(message.id)) view.push(message)
      continue
    }
    if (from < 0 || i <= from) continue
    if (message.role === "assistant") {
      const calls = message.content
        .filter((part) => part.type === "tool-call")
        .filter((part) => part.name === "read" && !part.providerExecuted && !part.namespace)
      if (!calls.length) continue
      for (const call of calls) {
        if (pending.has(call.id)) complete = false
        pending.add(call.id)
      }
      view.push(new AssistantMessage({ ...message, content: calls }))
      continue
    }
    const results = message.content.filter((part) => part.name === "read" && !part.providerExecuted && !part.namespace)
    if (!results.length) continue
    for (const part of results) {
      if (!pending.delete(part.id) || part.result.type !== "text") complete = false
    }
    view.push(new ToolMessage({ ...message, content: results }))
  }
  // Visible previous evidence can validate column identity locally. It is never sent with the proposal.
  const history = messages.slice(0, Math.max(0, from))
  const prior = history.findLastIndex((m) => m.role === "user" && (!m.id || !reports.has(m.id)))
  return { messages: view, history: prior < 0 ? [] : history.slice(prior), complete: complete && !pending.size }
}

/** One conditional edit, with an explicit way to abstain. No new tool or file authority. */
export const description =
  "Perform one independent review of the current rule. Compute a replacement from the source values and user requirements, avoiding any assumption about what the worker wrote. Only correct requests a write."

/** No path or original code is accepted from a reviewer. */
export const inputSchema = {
  type: "object",
  properties: {
    check: {
      type: "string",
      description:
        "Give the expected behavior at both boundaries. Identify how changing the previously omitted input alone changes the result, with units.",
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
        "For correct, return the whole arithmetic expression using every required input at its applicable value. Preserve units. No return keyword, path, semicolon or markup. Otherwise use an empty string.",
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
  return { signature, missing, params }
}

/** Scope independent boundary evidence to a visible signature and this turn's read pairs. */
export function protocol(
  receipt: Receipt,
  request: string,
  signatures: ReadonlySet<string>,
  view: ReturnType<typeof independentView>,
  previous?: Receipt,
) {
  const info = declaration(receipt, signatures)
  if (!info || !view.complete) return { description, inputSchema, rates: null }
  const label = description + " Visible signature: " + info.signature + "."
  const text = info.missing.length ? label + " Current expression ignores: " + info.missing.join(", ") + "." : label
  const rates = rateEvidence(request, info.signature, info.params, view.messages, view.history, receipt.file, previous)
  if (!rates) return { description: text, inputSchema, rates }
  const { params, total, part, scale, candidate } = rates
  const expression = {
    type: "string",
    enum: [candidate, ""],
    description:
      "Review the proposed expression against the current source. For correct, explicitly approve it by returning it exactly. If unsupported or incorrect, decline with an empty string. No other expression can be applied.",
  }
  const unitResults = {
    type: "array",
    items: { type: "number" },
    description:
      "For correct, give the current numeric results in parameter order (" +
      params.join(", ") +
      "). Set each parameter separately to " +
      scale +
      " with others zero, except that when testing " +
      params[part] +
      ", also set " +
      params[total] +
      " to " +
      scale +
      ". These are the individual unit prices in signature order. Otherwise use [].",
  }
  return {
    description:
      "Check one candidate for " +
      info.signature +
      " under the latest rule. " +
      params[total] +
      " includes " +
      params[part] +
      ". Proposed expression: " +
      candidate +
      ". Check the units independently. Only correct requests a write.",
    inputSchema: {
      ...inputSchema,
      properties: { ...inputSchema.properties, expression, unitResults },
      required: [...inputSchema.required, "unitResults"],
    },
    rates,
  }
}

const reportedFields = new Set(["check", "decision", "exception", "path", "oldString", "newString"])

export type Binding = {
  readonly target?: ReturnType<typeof target>
  readonly rates?: Rates | null
  readonly confirmed: () => boolean
}

/** Preserve the original boundaries and terminator for both proposal binding and execution. */
function replacement(before: NonNullable<ReturnType<typeof target>>, expression: string) {
  return before.expressionOnly ? expression : "return " + expression + (before.oldString.endsWith(";") ? ";" : "")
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
    Object.keys(x).some(
      (key) => !Object.hasOwn(inputSchema.properties, key) && !(binding.rates && key === "unitResults"),
    ) ||
    typeof x.expression !== "string" ||
    (x.exception !== undefined && typeof x.exception !== "string")
  )
    return invalidCall
  const fields = {
    decision: x.decision,
    check: x.check,
    ...(binding.rates ? { unitResults: x.unitResults } : {}),
    ...(x.exception === undefined ? {} : { exception: x.exception }),
  }
  if (x.decision !== "correct") return x.expression === "" ? { ...invalidCall, input: fields } : invalidCall
  if (binding.rates && x.expression !== binding.rates.candidate) return invalidCall
  if (!binding.target || !numericReplacement(x.expression, true) || x.expression.includes(";")) return invalidCall
  const { path, oldString } = binding.target
  const newString = replacement(binding.target, x.expression.trim())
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

/** Validate the entire proposal before making the bound edit available to permission checks. */
export function decide(
  receipt: Receipt,
  request: string,
  signatures: ReadonlySet<string>,
  call: ToolCall,
  rates?: Rates | null,
) {
  const x = call.input
  if (call.name !== "edit" || call.providerExecuted || call.namespace || !Predicate.isObject(x) || Array.isArray(x))
    return { error: invalid }
  if (
    Object.keys(x).some((key) => !reportedFields.has(key) && !(rates && key === "unitResults")) ||
    typeof x.check !== "string" ||
    x.check.trim().length < 5 ||
    x.check.length > 1024
  )
    return { error: invalid }
  if (x.decision === "unresolved") return { error: unresolved }
  if (x.decision === "keep")
    return exception(receipt, request, signatures, x.exception) ? { error: kept, kept: true } : { error: unresolved }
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
  if (!info || rates === null) return { error: invalid }
  const boundaries = rates ? rateExamples(rates, x.unitResults) : undefined
  if (rates && (!boundaries || newString !== replacement(before, rates.candidate))) return { error: invalid }
  const line = receipt.expressionOnly ? "return " + newString : newString
  const proof = expressionEvidence("function " + info.signature + " {", line, newString, request, boundaries)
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
