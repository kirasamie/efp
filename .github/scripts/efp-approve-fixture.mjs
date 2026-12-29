import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

// Exercise the normal approval boundary only on this runner's disposable pair of TypeScript exports.
const env = process.env
assert.equal(env.GITHUB_ACTIONS, "true")
assert.match(env.GITHUB_RUN_ID, /^\d+$/)
assert.match(env.GITHUB_RUN_ATTEMPT, /^\d+$/)
assert.equal(env.COMPOSE_PROJECT_NAME, "efp-ci-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT + "-restored")
assert.equal(env.EFP_WORKFLOW_GITHUB_REPO, "example/efp-compose-fixture")
const { runId, marker, branch, base } = JSON.parse(
  await readFile(join(env.RUNNER_TEMP, "efp-compose-state.json"), "utf8"),
)
assert.match(runId, /^[0-9a-f-]{36}$/)
assert.match(marker, /^[0-9a-f-]{36}$/)
assert.match(branch, /^feature\/workflow_[0-9a-f]{64}$/)
assert.match(base, /^[0-9a-f]{40,64}$/)

const origin = "http://127.0.0.1:4176"
async function request(path, body) {
  const response = await fetch(origin + "/api/efp/runs/" + runId + path, {
    method: body ? "POST" : "GET",
    headers: { origin, "x-efp-client": "workflow", "content-type": "application/json" },
    body: body && JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  })
  assert.equal(response.status, 200)
  return response.json()
}

const run = await request("")
assert.equal(run.runId, runId)
assert.equal(run.task, "Change title in banner.ts to 1 and create footer.ts with footer 2. Reference " + marker)
assert.equal(run.branch, branch)
assert.equal(run.baseRevision, base)
const saved = await request("/code-execution")
assert.equal(saved.attemptId, runId)
assert.equal(saved.branch, branch)
assert.equal(saved.revision, base)
assert.equal(saved.status, "succeeded")
assert.equal(saved.verification?.status, "passed")
assert.equal(saved.audit?.status, "accepted")
assert.equal(saved.humanReview, undefined)
assert.deepEqual(saved.models, { decision: "fixture/text", developer: "fixture/text", reviewer: "fixture/text" })
assert.deepEqual(saved.changedPaths, ["banner.ts", "footer.ts"])
const accepted = await request("/code-execution", { decision: "accept", comment: "CI fixture only, no publication." })
assert.equal(accepted.humanReview?.decision, "accept")
assert.equal(accepted.tree, saved.tree)
