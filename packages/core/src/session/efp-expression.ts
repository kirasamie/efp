// Static arithmetic on a single returned expression. No JavaScript or project code is executed.
const identifier = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/
const decimal = /^(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?$/

/** A deliberately small numeric grammar. Refuse ambiguous syntax and non-finite intermediate results. */
function calculate(source: string, values: ReadonlyMap<string, number>) {
  if (source.length > 512 || /[^\w$+*/().\s-]|\+\+|--|\/\/|\/\*|\*\*/.test(source)) return
  const tokens = source.match(/[\w$.]+|[+*/()-]/g)
  if (!tokens || tokens.length > 128) return
  const used = new Set<string>()
  let at = 0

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
    used.add(token)
    return values.get(token) ?? NaN
  }

  function product(depth: number) {
    let value = atom(depth)
    while (Number.isFinite(value) && (tokens?.[at] === "*" || tokens?.[at] === "/")) {
      const op = tokens[at++]
      const right = atom(depth)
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
export function expressionEvidence(signature: string, line: string, task: string) {
  const declaration = /^\s*(?:export\s+)?function\s+([a-zA-Z_$][\w$]*)\s*\(([^()]*)\)\s*\{\s*$/.exec(signature)
  const expression = /^\s*return\s+(.+?)\s*;?\s*$/.exec(line)?.[1]
  if (!declaration || !expression) return
  const params = declaration[2].split(",").map((v) => v.trim())
  if (params.length > 8 || new Set(params).size !== params.length || !params.every((v) => identifier.test(v))) return
  const evidence: string[] = []
  for (const { args, expected } of examples(task, declaration[1], params.length)) {
    const result = calculate(expression, new Map(params.map((v, i) => [v, args[i]])))
    if (!result) continue
    if (!evidence.length) {
      const missing = params.flatMap((v, i) => (result.used.has(v) ? [] : [i + 1]))
      if (missing.length) evidence.push("Review unused argument positions " + missing.join(","))
    }
    const mismatch =
      expected !== undefined && Math.abs(result.value - expected) > 1e-10 * Math.max(1, Math.abs(expected))
    evidence.push(
      declaration[1] +
        "(" +
        args.join(",") +
        ") = " +
        result.value +
        (mismatch ? " (expected " + expected + ", mismatch)" : ""),
    )
  }
  if (evidence.length) return "Static return expression only. " + evidence.join(". ")
  // The delegating model may omit examples. Inspect references only; never present a synthetic value as a test.
  const parsed = calculate(expression, new Map(params.map((v, i) => [v, i + 1])))
  if (!parsed) return
  const missing = params.flatMap((v, i) => (parsed.used.has(v) ? [] : [i + 1]))
  return (
    "Static return expression only. " +
    (missing.length ? "Review unused argument positions " + missing.join(",") : "All arguments referenced")
  )
}
