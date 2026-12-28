import { Schema } from "effect"

const Term = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(48))
const Criterion = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

/** Describes the requested change and the vocabulary to find its implementation. */
export const CodeTaskPlan = Schema.Struct({
  target: Schema.Literals(["implementation", "documentation"]),
  search: Schema.Array(Term).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  criteria: Schema.Array(Criterion).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
})

/** Returns the result of checking the proposed changes against the original request. */
export const CodeTaskReview = Schema.Struct({
  verdict: Schema.Literals(["accept", "reject"]),
})

/** Identifies example text files separately from executable source and assets. */
export function isDocumentation(path: string) {
  return /\.(?:md|txt)$/i.test(path)
}

/** Allows a documentation-only patch when the original request directly names documentation as the target. */
export function allowsDocumentationOnly(task: string) {
  const normal = task.trim().replace(/^(?:пожалуйста|please)[,\s]+/iu, "")
  return /^(?:(?:обнови|исправь|дополни|напиши|добавь|перепиши|подготовь)\s+(?:документаци[юя]|инструкци[юя]|глоссарий|readme|changelog|docs)|(?:update|fix|extend|write|add|revise|document)\s+(?:the\s+)?(?:documentation|readme|changelog|docs|guide))(?![\p{L}\p{N}_])/iu.test(normal)
}

/** Prioritizes exact inventory paths while retaining the original ranking for saved selection requests. */
export function relevantCodePaths(
  paths: readonly string[],
  plan: typeof CodeTaskPlan.Type,
  task: string,
  mode: "focused" | "legacy" = "focused",
) {
  const terms = new Set([...plan.search, ...task.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []]
    .map((term) => term.toLowerCase().trim()).filter(Boolean))
  const ranked = paths.filter((path) => plan.target === "documentation" || !isDocumentation(path)).map((path) => {
    const lower = path.toLowerCase()
    const leaf = lower.slice(lower.lastIndexOf("/") + 1)
    const matches = [...terms].filter((term) => lower.includes(term))
    const score = matches.length + matches.filter((term) => leaf.includes(term)).length * 2
    return { path, score }
  }).sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
  const names = mode === "focused" ? namedPaths(paths, task) : undefined
  if (names) {
    const exact = ranked.filter(({ path }) => names.has(path))
    if (exact.length === names.size) {
      // An exclusive instruction is a file boundary. Mentioning a reference alone is not.
      if (exact.length === 1 && exclusiveTarget(task, exact[0].path)) return [exact[0].path]
      // Leave room for supporting files without sending the entire inventory to the selector.
      const related = ranked.filter(({ path, score }) => score > 0 && !names.has(path)).slice(0, 12)
      return [...exact, ...related].map(({ path }) => path)
    }
  }
  const selected: string[] = []
  let length = 0
  for (const { path } of ranked) {
    length += path.length + 4
    if (length > 16_000) break
    selected.push(path)
  }
  return selected
}

/** Match only an explicit, single-file edit instruction followed by the exact inventory path. */
function exclusiveTarget(task: string, path: string) {
  const normal = task.replaceAll("\\", "/")
  const clauses = normal.split(/(?:^|[\s.!?])(?:edit|change|modify|update|измени|исправь|обнови|правь)\s+(?:only|только)\s+(?:(?:the file|файл)\s+)?/iu)
  return clauses.slice(1).some((part) => {
    const text = part.replace(/^[\x60"'«]/, "").replace(/^\.\//, "")
    return text.startsWith(path) && /^(?:$|[\s.,!?;:\x60"'»])/.test(text.slice(path.length))
  })
}

/** Unqualified filenames must be unambiguous. Only the ranked Git inventory can supply candidate paths. */
function namedPaths(paths: readonly string[], task: string) {
  const tokens = task.replaceAll("\\", "/").matchAll(/`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|«([^»\r\n]+)»|[^\s`"'«»<>,;:!?]+/gu)
  const names = new Set<string>()
  for (const [raw, code, double, single, quoted] of tokens) {
    const path = code ?? double ?? single ?? quoted ?? raw.replace(/\.$/, "")
    if (!/\.[a-z][a-z0-9]*$/i.test(path)) continue
    if (!path.includes("/") && paths.some((entry) => entry.endsWith("/" + path))) return
    names.add(path.replace(/^\.\//, ""))
    if (names.size > 3) return
  }
  return names.size > 0 ? names : undefined
}
