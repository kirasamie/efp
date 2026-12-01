import { expect, test } from "bun:test"
import { evaluateRegression } from "./regression"

const sha = "a".repeat(40)
const pass = { name: "api", status: "passed", evidence: "api-report.json" }
function check(checks: unknown[], revision = sha) {
  return evaluateRegression(sha, { revision, checks }, ["api"])
}
test("requires deployed revision and complete evidence", () => {
  expect(check([pass])).toBe("eligible-for-review")
  expect(check([pass], "b".repeat(40))).toBe("revision-mismatch")
  for (const rows of [[], [pass, pass], [{ ...pass, evidence: " " }], [{ ...pass, status: "unavailable" }]]) {
    expect(check(rows)).toBe("incomplete")
  }
})
test("regression and malformed input cannot pass", () => {
  expect(check([{ ...pass, status: "failed" }])).toBe("regression")
  expect(() => check([{}])).toThrow()
})
