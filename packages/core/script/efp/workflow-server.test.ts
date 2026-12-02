import { expect, test } from "bun:test"
import { startWorkflowServer } from "./workflow-server"
test("serves health and evaluates regression over loopback", async () => {
  const revision = "b".repeat(40)
  const server = startWorkflowServer(0, revision)
  try {
    expect(await (await fetch(new URL("/health", server.url))).json()).toMatchObject({ status: "ok" })
    const url = new URL("/regression/evaluate", server.url)
    const stale = await fetch(url, { method: "POST", body: JSON.stringify({ revision: "a".repeat(40), report: {} }) })
    expect(stale.status).toBe(409)
    const report = {
      revision,
      checks: ["api", "client", "recovery"].map((name) => ({ name, status: "passed", evidence: "fixture" })),
    }
    const response = await fetch(url, { method: "POST", body: JSON.stringify({ revision, report }) })
    expect(await response.json()).toEqual({ verdict: "eligible-for-review" })
    expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(400)
  } finally {
    await server.stop(true)
  }
})
