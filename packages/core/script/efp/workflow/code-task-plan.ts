import { Schema } from "effect"

const Term = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(48))
const Criterion = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

/** Describes the requested change and the vocabulary to find its implementation. */
export const CodeTaskPlan = Schema.fromJsonString(Schema.Struct({
  target: Schema.Literals(["implementation", "documentation"]),
  search: Schema.Array(Term).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  criteria: Schema.Array(Criterion).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
}))

/** Returns the result of checking the proposed changes against the original request. */
export const CodeTaskReview = Schema.fromJsonString(Schema.Struct({
  verdict: Schema.Literals(["accept", "reject"]),
}))

/** Identifies example text files separately from executable source and assets. */
export function isDocumentation(path: string) {
  return /\.(?:md|txt)$/i.test(path)
}

/** Allows a documentation-only patch when the original request directly names documentation as the target. */
export function allowsDocumentationOnly(task: string) {
  const normal = task.trim().replace(/^(?:пожалуйста|please)[,\s]+/iu, "")
  return /^(?:(?:обнови|исправь|дополни|напиши|добавь|перепиши|подготовь)\s+(?:документаци[юя]|инструкци[юя]|глоссарий|readme|changelog|docs)|(?:update|fix|extend|write|add|revise|document)\s+(?:the\s+)?(?:documentation|readme|changelog|docs|guide))(?![\p{L}\p{N}_])/iu.test(normal)
}

/** Ranks matching source locations under a fixed inventory budget. */
export function relevantCodePaths(paths: readonly string[], plan: typeof CodeTaskPlan.Type, task: string) {
  const terms = new Set([...plan.search, ...task.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []]
    .map((term) => term.toLowerCase().trim()).filter(Boolean))
  const ranked = paths.filter((path) => plan.target === "documentation" || !isDocumentation(path)).map((path) => {
    const lower = path.toLowerCase()
    const leaf = lower.slice(lower.lastIndexOf("/") + 1)
    const matches = [...terms].filter((term) => lower.includes(term))
    const score = matches.length + matches.filter((term) => leaf.includes(term)).length * 2
    return { path, score }
  }).sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
  const selected: string[] = []
  let length = 0
  for (const { path } of ranked) {
    length += path.length + 4
    if (length > 16_000) break
    selected.push(path)
  }
  return selected
}
