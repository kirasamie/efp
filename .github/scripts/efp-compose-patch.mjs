import assert from "node:assert/strict"
import { startWorkflowServer } from "./packages/core/script/efp/workflow-server.ts"
import { readProviderTextConfig } from "./packages/core/script/efp/workflow/provider-text.ts"

// CI only. Run with the main Workflow service stopped so only one process owns the database.
// The production router, SDK sessions, Git and SQLite are real. Only provider replies are local.
const [id, phase] = process.argv.slice(2)
assert.ok(phase === "stage" || phase === "audit")
assert.match(id, /^[0-9a-f-]{36}$/)
assert.equal(process.env.EFP_WORKFLOW_REPO, "/workspace")
assert.equal(process.env.EFP_WORKFLOW_DB, "/data/runs.sqlite")
assert.equal(await Bun.file("/workspace/banner.ts").text(), "export const title = 0\n")
const webOrigin = "http://127.0.0.1:4176"
const replies =
  phase === "audit"
    ? [{ verdict: "accept", comment: "Checked both staged exports and syntax." }]
    : [
        { target: "implementation", criteria: ["The exported title equals 1 and footer equals 2."] },
        {
          groups: [
            { goal: "Change title", ids: [1] },
            { goal: "Create footer", ids: [2] },
          ],
        },
        { file1: [{ before: "= 0", after: "= 1" }] },
        { file1: [{ before: "", after: "export const footer = 2\n" }] },
        { verdict: "accept", comment: "Both values match." },
      ]
const providerConfig = readProviderTextConfig({
  AI_API_PROVIDER: "fixture",
  AI_API_BASE_URL: "https://fixture.invalid/v1",
  AI_MODEL_ID: "fixture/text",
  AI_API_KEY: "offline-fixture",
  AI_API_RESPONSE_FORMAT: "json_schema",
})
assert.ok(providerConfig)
const server = startWorkflowServer(0, undefined, {
  repoRoot: "/workspace",
  gitBaseBranch: "develop",
  dbPath: "/data/runs.sqlite",
  webOrigin,
  providerConfig,
  providerOptions: {
    fetch: async () => {
      const reply = replies.shift()
      assert.ok(reply, "Unexpected model request")
      return Response.json({
        choices: [{ message: { content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      })
    },
  },
})

/** Drive the same API as the client against the task accepted by the Compose service. */
async function request(path, body) {
  const response = await fetch(new URL("/api/efp/runs/" + id + path, server.url), {
    method: body ? "POST" : "GET",
    headers: { origin: webOrigin, "x-efp-client": "workflow", "content-type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  assert.equal(response.status, 200)
  return response.json()
}

try {
  const task = await request("")
  assert.match(
    task.task,
    /^Change title in banner\.ts to 1 and create footer\.ts with footer 2\. Reference [0-9a-f-]{36}$/,
  )
  assert.equal(task.status, "accepted")
  if (phase === "audit") {
    const saved = await request("/code-execution")
    assert.equal(saved.verification?.status, "passed")
    assert.equal(saved.audit, undefined)
    assert.equal(saved.humanReview, undefined)
    assert.deepEqual(saved.changedPaths, ["banner.ts", "footer.ts"])
  }
  const action =
    phase === "audit" ? { action: "audit" } : { action: "start", batch: { edit: ["banner.ts"], create: ["footer.ts"] } }
  let patch = await request("/code-execution", action)
  for (let attempt = 0; (patch.status === "running" || patch.audit?.status === "running") && attempt < 360; attempt++) {
    await Bun.sleep(250)
    patch = await request("/code-execution")
  }
  assert.equal(patch.status, "succeeded", patch.failure)
  assert.equal(replies.length, 0)
  assert.equal(patch.branch, task.branch)
  assert.equal(patch.review, "accepted")
  assert.deepEqual(patch.changedPaths, ["banner.ts", "footer.ts"])
  assert.equal(new Set(patch.sessions.map((session) => session.sessionId)).size, 4)
  assert.match(patch.diff, /\+export const title = 1/)
  assert.match(patch.tree, /^[a-f0-9]{40,64}$/)
  if (phase === "audit") {
    assert.equal(patch.audit?.status, "accepted", patch.audit?.failure)
    assert.ok(patch.audit?.sessionId && patch.sessions.every((session) => session.sessionId !== patch.audit.sessionId))
    console.log("Workflow completed an independent audit session using one offline response")
  } else console.log("Workflow staged two TypeScript files with four agent sessions and five offline responses")
} finally {
  await server.stop(true)
}
