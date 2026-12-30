// Static arithmetic on a single returned expression. No JavaScript or project code is executed.
const identifier = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/
const decimal = /^(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?$/

function tokenize(source: string) {
  if (source.length > 512 || /[^\w$+*/(). \t-]|\+\+|--|\/\/|\/\*|\*\*/.test(source)) return
  const tokens = source.match(/[\w$.]+|[+*/()-]/g)
  if (tokens && tokens.length <= 128) return tokens
}

/** Only a complete, standalone expression. Never infer missing operands or expose a hidden line. */
export function reportedValue(line: string, answer: string) {
  const match = /^return[ \t]+(.+?);?$/.exec(line)
  if (!match || !tokenize(match[1])) return
  const body = match[1]
  const text = answer.trim()
  if (text === body || text === "`" + body + "`") return body
}

/** Expand unsigned decimal constants only. Preserve every operator, parenthesis and token boundary. */
function returnExpression(line: string, params: readonly string[]) {
  if (line.length > 1024) return
  const body = /^(?:const[ \t]+([^;]{1,512});[ \t]*)?return[ \t]+(.+?);?$/.exec(line.trim())
  if (!body) return
  const bindings = new Map<string, string>()
  if (body[1] !== undefined) {
    for (const binding of body[1].split(",")) {
      const pair = binding.split("=").map((part) => part.trim())
      if (pair.length !== 2 || !identifier.test(pair[0]) || !decimal.test(pair[1])) return
      if (bindings.size >= 8 || bindings.has(pair[0]) || params.includes(pair[0])) return
      bindings.set(pair[0], pair[1])
    }
  }
  const tokens = tokenize(body[2])
  if (!tokens) return
  const expanded = tokens.map((token) => bindings.get(token) ?? token).join(" ")
  if (expanded.length > 512) return
  return expanded
}

/** A deliberately small numeric grammar. Refuse ambiguous syntax and non-finite intermediate results. */
function calculate(source: string, values: ReadonlyMap<string, number>, affine = false) {
  const tokens = tokenize(source)
  if (!tokens) return
  const used = new Set<string>()
  let at = 0
  let references = 0

  function atom(depth: number): number {
    if (depth > 16) return NaN
    const token = tokens?.[at++]
    if (!token) return NaN
    if (token === "-") return -atom(depth + 1)
    if (token === "+") return atom(depth + 1)
    if (token === "(") {
      const value = sum(depth + 1)
      return tokens?.[at++] === ")" ? value : NaN
    }
    if (decimal.test(token)) return Number(token.replaceAll("_", ""))
    references++
    used.add(token)
    return values.get(token) ?? NaN
  }

  function product(depth: number) {
    const start = references
    let value = atom(depth)
    while (Number.isFinite(value) && (tokens?.[at] === "*" || tokens?.[at] === "/")) {
      const op = tokens[at++]
      const before = references
      const right = atom(depth)
      // A product of two variable terms or a variable divisor cannot be checked by basis vectors.
      if (affine && references !== before && (op === "/" || before !== start)) return NaN
      if (!Number.isFinite(right)) return NaN
      value = op === "*" ? value * right : value / right
    }
    return value
  }

  function sum(depth: number) {
    let value = product(depth)
    while (Number.isFinite(value) && (tokens?.[at] === "+" || tokens?.[at] === "-")) {
      const op = tokens[at++]
      const right = product(depth)
      value = op === "+" ? value + right : value - right
    }
    return value
  }

  const value = sum(0)
  if (at === tokens.length && Number.isFinite(value)) return { value, used }
}

/** Recover isolated values only from a visible, zero-based affine expression in the same parameters. */
export function unitValues(line: string, params: readonly string[], scale: number) {
  const expression = returnExpression(line, params)
  if (!expression) return
  const evaluate = (unit: number) =>
    calculate(expression, new Map(params.map((p, i) => [p, i === unit ? scale : 0])), true)?.value
  if (evaluate(-1) !== 0) return
  return params.map((_, i) => evaluate(i))
}

/** Inline only fresh local decimal aliases in one arithmetic return, preserving the original operator sequence. */
export function inlineReturn(text: string, header: string, source: string) {
  if (text.length > 1024 || !text.includes("\n") || /[\r\u2028\u2029]/.test(text)) return
  const declarations = text.split("\n")
  const tail = declarations.pop()?.trim()
  if (!tail || !/^return[ \t]/.test(tail) || declarations.length > 8) return
  const aliases = new Map<string, string>()
  for (const statement of declarations) {
    const found = /^const[ \t]+([^;]+);$/.exec(statement.trim())
    if (!found) return
    for (const binding of found[1].split(",")) {
      const [name, value, ...more] = binding.split("=").map((part) => part.trim())
      if (
        more.length ||
        !identifier.test(name) ||
        !value ||
        !decimal.test(value) ||
        aliases.size >= 8 ||
        aliases.has(name) ||
        source.includes(name) ||
        /^(?:this|eval|arguments|super|return|const|new|await|yield)$/.test(name)
      )
        return
      aliases.set(name, value)
    }
  }
  const tokens = tokenize(tail.slice(6).replace(/;$/, ""))
  if (!tokens || !Array.from(aliases.keys()).every((name) => tokens.includes(name))) return
  const line = tail.replace(/[\w$.]+/g, (token) => aliases.get(token) ?? token)
  if (!expressionEvidence(header, line, line, "")) return
  return (text.match(/^[ \t]*/)?.[0] ?? "") + line
}

/** Reject executable syntax even if a model attempts to add it in a corrective edit. */
export function numericReplacement(value: string, expressionOnly: boolean) {
  if (value.length > 1024 || /[\r\n\u2028\u2029]/.test(value)) return false
  const body = value.trim()
  if (!expressionOnly && !/^return[ \t]/.test(body)) return false
  const expression = returnExpression(expressionOnly ? "return " + body : body, [])
  if (!expression) return false
  const names = tokenize(expression)?.filter((x) => identifier.test(x))
  if (!names) return false
  const values = new Map(Array.from(new Set(names), (key, i) => [key, i + 1]))
  return !!calculate(expression, values)
}

/** Only explicit numeric examples from the task or the caller's independent brief can become inputs. */
function examples(text: string, name: string, size: number) {
  const cases = new Map<string, { args: number[]; expected?: number }>()
  const ambiguous = new Set<string>()
  const pattern =
    /(?<![\w$.])([a-zA-Z_$][\w$]{0,80})\(([-+_0-9., \t]{1,180})\)(?:[ \t]*={1,3}[ \t]*([0-9._+*/() \t-]{1,160})(?=\r?$))?/gm
  for (const match of text.matchAll(pattern)) {
    if (match[1] !== name) continue
    const parts = match[2].split(",").map((part) => part.trim())
    if (parts.length !== size || parts.some((part) => !decimal.test(part.replace(/^[+-]/, "")))) continue
    const args = parts.map((part) => Number(part.replaceAll("_", "")))
    if (!args.every(Number.isFinite)) continue
    const expected = match[3] ? calculate(match[3], new Map())?.value : undefined
    const key = args.join(",")
    if (cases.size === 4 && !cases.has(key)) continue
    const previous = cases.get(key)
    if (previous?.expected !== undefined && expected !== undefined && previous.expected !== expected) ambiguous.add(key)
    if (ambiguous.has(key)) cases.set(key, { args })
    else if (!previous || expected !== undefined) cases.set(key, { args, expected })
  }
  return cases.values()
}

/**
 * Check only the arithmetic of a reported return line matched to a committed hunk.
 * The signature supplies argument order. No claim is made about guards or the surrounding program.
 */
export function expressionEvidence(
  signature: string,
  line: string,
  reported: string,
  task: string | undefined,
  boundaries: readonly { args: readonly number[]; expected: number }[] = [],
) {
  // Match normalized, visible tokens only. Neither the order nor the values of hidden arguments
  // may influence whether a match is reported.
  if (task === undefined) {
    const saved = returnExpression(line, [])
    if (saved && reported.split("\n").some((text) => returnExpression(text, []) === saved))
      return {
        text: "Reported expression matches the saved edit. Verify semantics against the task.",
        needsReview: false,
      }
    return
  }
  const declaration = /^\s*(?:export\s+)?function\s+([a-zA-Z_$][\w$]*)\s*\(([^()]*)\)\s*\{\s*$/.exec(signature)
  if (!declaration) return
  const params = declaration[2].split(",").map((v) => v.trim())
  if (params.length > 8 || new Set(params).size !== params.length || !params.every((v) => identifier.test(v))) return
  const expression = returnExpression(line, params)
  if (!expression) return
  if (
    !reportedValue(line, reported) &&
    !reported.split("\n").some((text) => returnExpression(text, params) === expression)
  )
    return
  // Independent probes can only reject an edit. They never enter user-visible example results.
  for (const { args, expected } of boundaries) {
    if (args.length !== params.length) return
    const result = calculate(expression, new Map(params.map((v, i) => [v, args[i]])), true)
    if (!result || Math.abs(result.value - expected) > 1e-10 * Math.abs(expected)) return
  }
  const evidence: string[] = []
  const named = new Set(task.match(/[a-zA-Z_$][\w$]*/g))
  let needsReview = false
  for (const { args, expected } of examples(task, declaration[1], params.length)) {
    const result = calculate(expression, new Map(params.map((v, i) => [v, args[i]])))
    if (!result) return
    if (!evidence.length) {
      const missing = params.flatMap((v, i) => (result.used.has(v) ? [] : [i + 1]))
      if (missing.length) evidence.push("Review unused argument positions " + missing.join(","))
    }
    const mismatch =
      expected !== undefined && Math.abs(result.value - expected) > 1e-10 * Math.max(1, Math.abs(expected))
    // An unused parameter alone is not a defect. Escalate only a concrete discrepancy
    // or an explicitly named input exercised by this user's example.
    if (mismatch || params.some((name, i) => named.has(name) && args[i] !== 0 && !result.used.has(name)))
      needsReview = true
    evidence.push(
      declaration[1] +
        "(" +
        args.join(",") +
        ") = " +
        result.value +
        (mismatch ? " (expected " + expected + ", mismatch)" : ""),
    )
  }
  if (evidence.length)
    return { text: "Static return expression only. " + evidence.join(". "), needsReview, checkedExamples: true }
  // The delegating model may omit examples. Inspect references only; never present a synthetic value as a test.
  const reference = calculate(expression, new Map(params.map((v, i) => [v, i + 1])))
  if (!reference) return
  const missing = params.flatMap((v, i) => (reference.used.has(v) ? [] : [i + 1]))
  return {
    needsReview: false,
    text:
      "Static return expression only. " +
      (missing.length ? "Review unused argument positions " + missing.join(",") : "All arguments referenced"),
  }
}
