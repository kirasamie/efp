import { expect, test } from "bun:test"
import { startWorkflowServer } from "./workflow-server"
test("serves health and evaluates regression over loopback", async () => {
  const server = startWorkflowServer(0)
  try {
    expect(await (await fetch(new URL("/health", server.url))).json()).toMatchObject({ status: "ok" })
    const url = new URL("/regression/evaluate", server.url)
    const revision = "b".repeat(40)
    const report = { revision, checks: ["api", "client", "recovery"].map(name => ({ name, status: "passed", evidence: "fixture" })) }
    const response = await fetch(url, { method: "POST", body: JSON.stringify({ revision, report }) })
    expect(await response.json()).toEqual({ verdict: "eligible-for-review" })
    expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(400)
  } finally {
    server.stop(true)
  }
})
