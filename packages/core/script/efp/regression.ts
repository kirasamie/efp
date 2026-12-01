import { Schema } from "effect"

const Check = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["passed", "failed", "unavailable"]),
  evidence: Schema.String,
})

const Report = Schema.Struct({
  revision: Schema.String,
  checks: Schema.Array(Check),
})

export function evaluateRegression(deployed: string, input: unknown, required: readonly string[]) {
  const report = Schema.decodeUnknownSync(Report)(input)
  if (!/^[a-f0-9]{40}$/.test(deployed) || report.revision !== deployed) return "revision-mismatch"
  if (report.checks.some((check) => check.status === "failed")) return "regression"
  if (report.checks.some((check) => check.status !== "passed" || !check.evidence.trim())) return "incomplete"
  if (!required.length || required.some((name) => report.checks.filter((check) => check.name === name).length !== 1))
    return "incomplete"
  return "eligible-for-review"
}

if (import.meta.main) {
  const [revision, file] = Bun.argv.slice(2)
  try {
    if (!revision || !file) throw new Error("Expected deployed SHA and JSON report path")
    const verdict = evaluateRegression(revision, await Bun.file(file).json(), ["api", "client", "recovery"])
    console.log(verdict)
    process.exitCode = verdict === "eligible-for-review" ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid regression report")
    process.exitCode = 2
  }
}
