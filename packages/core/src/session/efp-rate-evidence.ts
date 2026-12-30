import type { LLMRequest } from "@opencode/ai/effect"
import { unitValues } from "./efp-expression.js"
import { snapshot } from "./efp-read-context.js"
import { matches, namesFile, type Receipt } from "./efp-worker-edit.js"

/** Extra evidence can veto a proposed correction, never select a file or authorize a write. */
export type Rates = {
  readonly params: readonly string[]
  readonly total: number
  readonly part: number
  readonly scale: number
  readonly prices: readonly number[]
  readonly candidate: string
}

const scales = new Map([
  ["unit", 1],
  ["thousand", 1_000],
  ["million", 1_000_000],
  ["billion", 1_000_000_000],
])

/** Accept only a single explicitly selected row in a plain, uniformly scaled table. */
function table(lines: readonly string[], request: string, arity?: number) {
  const [header, ...rows] = lines.map((line) => line.slice(line.indexOf(": ") + 2).split(","))
  if (!header || (arity !== undefined && header.length !== arity + 1) || !/^[a-zA-Z_]\w*$/.test(header[0])) return
  const names: string[] = []
  const units = new Set<string>()
  for (const column of header.slice(1)) {
    const field = /^([a-zA-Z_]\w{0,79})_per_([a-z]+)(?:_[a-z]{3})?$/.exec(column)
    if (!field) return
    names.push(field[1])
    units.add(column.slice(field[1].length))
  }
  if (new Set(names).size !== names.length || units.size !== 1) return
  const scale = scales.get(header[1].slice(names[0].length).split("_")[2])
  if (!scale) return
  const keys = new Set(request.match(/[a-zA-Z0-9_][\w-]*/g))
  const selected: { key: string; cells: string[]; values: number[] }[] = []
  for (const [key, ...cells] of rows) {
    if (!/^[\w-]{1,80}$/.test(key) || cells.length !== names.length) return
    if (!keys.has(key)) continue
    if (!cells.every((v) => /^(?:0|[1-9]\d{0,11})(?:\.\d{1,12})?$/.test(v))) return
    selected.push({ key, cells, values: cells.map(Number) })
  }
  if (selected.length !== 1) return

  return { names, header, scale, ...selected[0] }
}

/** A filename, column or arbitrary word must never select a row for another recipient. */
export function requestedRate(request: string) {
  const key =
    /(?:^|\s)(?:тариф(?:а|у|е|ом)?|цены|ставки|tariff|plan|(?:prices?|rates?)(?: for)?)\s+([\w-]{1,80})(?=$|[\s,!?;]|\.(?!\w))/giu
  const keys = new Set(Array.from(request.matchAll(key), (m) => m[1]))
  if (keys.size === 1) return [...keys][0]
}

/** Only the requested numeric record and its units may cross into a worker's brief. */
export function selectedRates(text: string, path: string, request: string) {
  const page = snapshot(text)
  const key = requestedRate(request)
  if (!key || !page || page.header !== "Read file " + path + ", lines 1-" + page.lines.length) return
  const row = table(page.lines, key)
  if (!row || row.names.length > 12 || row.header[0].length > 80) return
  return [row.header.join(","), [row.key, ...row.cells].join(",")].join("\n")
}

/** Collect bounded, model-visible textual results only. */
function results(messages: LLMRequest["messages"], name: "read" | "subagent") {
  return messages.flatMap((message) =>
    message.role !== "tool"
      ? []
      : message.content.flatMap((item) =>
          item.name === name &&
          !item.namespace &&
          !item.providerExecuted &&
          item.result.type === "text" &&
          typeof item.result.value === "string" &&
          item.result.value.length <= 65_536
            ? [item.result.value]
            : [],
        ),
  )
}

/**
 * For aliases, require unique coefficients from a previous saved expression and
 * the same row and columns in its own snapshot. No historical rate becomes a current price.
 */
function align(
  row: NonNullable<ReturnType<typeof table>>,
  path: string,
  signature: string,
  params: readonly string[],
  history: LLMRequest["messages"],
  file?: string,
  receipt?: Receipt,
) {
  const order = params.map((p) => row.names.indexOf(p))
  if (!order.includes(-1)) return order
  if (!file || !receipt || receipt.needsReview || receipt.expressionOnly || history.length > 24) return
  const pages = results(history, "read").map(snapshot)
  const sources = pages.filter((page) => page?.header.startsWith("Read file " + path + ", lines "))
  const declarations = pages.filter((page) => page?.header.startsWith("Read file " + file + ", lines "))
  if (sources.length !== 1 || declarations.length !== 1 || !sources[0] || !declarations[0]) return
  const visible = declarations[0].lines.filter(
    (line) => line.replace(/^\d+: \s*(?:export\s+)?function\s+/, "").replace(/\s/g, "") === signature + "{",
  )
  if (visible.length !== 1) return
  const previous = table(sources[0].lines, row.key, params.length)
  if (!previous || previous.header.join(",") !== row.header.join(",")) return
  const reports = results(history, "subagent")
  if (reports.length !== 1 || reports[0] !== receipt.report) return
  const [line, note] = reports[0].split("\n\n[EFP check] ")
  if (
    !matches(receipt, file, line) ||
    !note?.startsWith("Worker writes completed 1/1.") ||
    !note.includes("Static return expression only. " + signature.split("(")[0] + "(")
  )
    return
  const values = unitValues(line, params, previous.scale)
  if (!values) return
  for (const [i, value] of values.entries()) {
    if (value === undefined) return
    const columns = previous.values.flatMap((v, j) => (Math.abs(v - value) <= 1e-10 * Math.abs(v) ? [j] : []))
    if (columns.length !== 1 || (order[i] !== -1 && order[i] !== columns[0])) return
    order[i] = columns[0]
  }
  if (new Set(order).size === params.length) return order
}

/**
 * Use the independent view for values. Undefined leaves unrelated reviews alone.
 * Null blocks a recognized inclusion with missing or ambiguous rate evidence.
 */
export function rateEvidence(
  request: string,
  signature: string,
  params: readonly string[],
  messages: LLMRequest["messages"],
  history: LLMRequest["messages"],
  file?: string,
  previous?: Receipt,
) {
  const relation =
    /(?<![\w$.])([a-zA-Z_$][\w$]*)\s+(?:(?:already|уже)\s+)?(?:includes|contains|включает)\s+([a-zA-Z_$][\w$]*)(?![\w$]|\.\w)/giu
  const pairs = [...request.matchAll(relation)].filter((m) => params.includes(m[1]) && params.includes(m[2]))
  if (!pairs.length || !/\.csv\b/i.test(request)) return
  const pricing = /(?:^|\s)(?:prices?|rates?|tariffs?|(?:тариф|ставк|цен)\p{L}*)(?!\.csv\b)(?=$|[\s,.:;!?])/iu
  if (!pricing.test(request)) return
  if (pairs.length !== 1 || pairs[0][1] === pairs[0][2] || new Set(params).size !== params.length) return null
  const total = params.indexOf(pairs[0][1])
  const part = params.indexOf(pairs[0][2])
  const sources = results(messages, "read").flatMap((value) => {
    const path = /^Read file (.+\.csv), lines /i.exec(value)?.[1]
    return path && namesFile(request, path) ? [{ path, value }] : []
  })
  if (sources.length !== 1) return null
  const page = snapshot(sources[0].value)
  const row = page && table(page.lines, request, params.length)
  if (!row) return null
  const order = align(row, sources[0].path, signature, params, history, file, previous)
  if (!order) return null
  const prices = order.map((column) => row.values[column])
  const terms = params.map((name, i) => {
    const quantity = i === total ? "(" + name + " - " + params[part] + ")" : name
    return quantity + " * " + prices[i]
  })
  const candidate = "(" + terms.join(" + ") + ") / " + row.scale
  if (candidate.length > 512 || prices.some((v) => String(v).includes("e"))) return null
  return { params, total, part, scale: row.scale, prices, candidate }
}

/** Hold the whole fixed while the included part ranges from empty to full. Check other inputs independently. */
export function rateExamples(rates: Rates, results: unknown) {
  const { params, total, part, scale, prices } = rates
  if (!Array.isArray(results) || results.length !== prices.length || prices.some((v, i) => results[i] !== v)) return
  const points = prices.map((expected, i) => ({
    args: params.map((_, j) => (j === i || (i === part && j === total) ? scale : 0)),
    expected,
  }))
  points.push({ args: params.map(() => 0), expected: 0 })
  if (scale > 1) {
    points.push({
      args: params.map((_, i) => (i === total ? scale : i === part ? scale / 2 : 0)),
      expected: (prices[total] + prices[part]) / 2,
    })
  }
  return points
}
