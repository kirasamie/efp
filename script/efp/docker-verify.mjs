import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

// CI runs this against fresh demo volumes, then recreates both containers without removing the volumes.
const phase = process.argv[2]
assert.ok(["before", "after", "restored", "access", "binding"].includes(phase), "Unknown Compose verification stage")
const stateFile = join(process.env.RUNNER_TEMP, "efp-compose-state.json")
const web = "http://127.0.0.1:4319"
const workflow = "http://127.0.0.1:4176"
const location = new URLSearchParams({ "location[directory]": "/workspace" })
const client = { "x-efp-client": "workflow" }
const task = (marker) => "Change title in banner.ts to 1 and create footer.ts with footer 2. Reference " + marker

function compose(...args) {
  return execFileSync("docker", ["compose", ...args], { encoding: "utf8", timeout: 20_000 }).trim()
}

async function request(origin, path, { method = "GET", headers, body, status = 200 } = {}) {
  const response = await fetch(origin + path, {
    method,
    // Both checks restart the server via synchronous Compose calls in this same process.
    // Never reuse a socket from the previous container lifetime or retry a state-changing request.
    headers: {
      origin,
      ...(["binding", "access"].includes(phase) ? { connection: "close" } : {}),
      ...headers,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body && JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  })
  assert.equal(response.status, status, `${method} ${origin}${path} returned ${response.status}`)
  return response
}

async function page(origin) {
  const response = await request(origin, "/")
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/)
  const src = (await response.text()).match(/<script\b[^>]*\bsrc="([^"]+)"/)?.[1]
  assert.ok(src, "Missing compiled client entry")
  const asset = new URL(src, origin)
  assert.equal(asset.origin, origin)
  const script = await request(origin, asset.pathname + asset.search)
  assert.match(script.headers.get("content-type") ?? "", /javascript/)
  await script.body?.cancel()
}

async function pair() {
  const denied = await request(web, "/api/session", { status: 401 })
  await denied.body?.cancel()
  const code = compose("exec", "-T", "web", "efp-pair")
  assert.ok(/^[A-Za-z0-9_-]{32}$/.test(code), "Invalid pairing code format")
  const response = await request(web, "/efp/pair", {
    method: "POST",
    headers: { authorization: "Bearer " + code },
  })
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0]
  const { proof } = await response.json()
  assert.ok(cookie && proof, "Missing paired session")
  const headers = { cookie, "x-efp-session": proof }
  const workspace = await (await request(web, "/efp/session", { headers })).json()
  assert.equal(workspace.directory, "/workspace")
  assert.match(workspace.scope, /^[a-f0-9]{32}$/)
  assert.equal(workspace.revision, process.env.GITHUB_SHA)
  return { headers, scope: workspace.scope }
}

async function create(headers, repository) {
  const marker = randomUUID()
  const path = "compose-" + marker + ".txt"
  const { data: session } = await (
    await request(web, "/api/session", {
      method: "POST",
      headers,
      body: { title: marker },
    })
  ).json()
  assert.match(session.id, /^ses_[\w-]+$/)
  const file = async (operation, payload) => {
    const response = await request(web, `/api/experimental/fs/${operation}?${location}&path=${path}`, {
      method: "POST",
      headers,
      body: { payload },
    })
    return (await response.json()).data.status
  }
  assert.equal(await file("create", { kind: "file" }), "created")
  assert.equal(await file("update", { expectedSha256: createHash("sha256").digest("hex"), content: marker }), "saved")
  const run = await (
    await request(workflow, "/api/efp/runs", {
      method: "POST",
      headers: client,
      status: 201,
      body: {
        requestId: marker,
        repoId: repository.repoId,
        expectedBaseRevision: repository.baseRevision,
        task: task(marker),
      },
    })
  ).json()
  assert.equal(run.status, "accepted")
  assert.match(run.branch, /^feature\/workflow_[a-f0-9]{64}$/)
  return { marker, sessionId: session.id, runId: run.runId, branch: run.branch, base: repository.baseRevision }
}

// The staged index lives in the repository volume. Its matching files must survive in Workflow data.
async function verifyPatch(state) {
  const path = "/api/efp/runs/" + state.runId + "/code-execution"
  const current = async () => (await request(workflow, path, { headers: client })).json()
  const patch = await current()
  assert.equal(patch.status, "succeeded")
  assert.equal(patch.branch, state.branch)
  assert.equal(patch.revision, state.base)
  assert.deepEqual(patch.changedPaths, ["banner.ts", "footer.ts"])
  assert.equal(patch.sessions.length, 4)
  assert.equal(patch.verificationConfigured, true)
  assert.ok(patch.worktree.startsWith("/data/worktrees/efp-code-" + state.runId + "-"))
  assert.equal(compose("exec", "-T", "workflow", "cat", patch.worktree + "/banner.ts"), "export const title = 1")
  assert.equal(compose("exec", "-T", "workflow", "cat", patch.worktree + "/footer.ts"), "export const footer = 2")
  const git = (...args) => compose("exec", "-T", "workflow", "git", "-C", patch.worktree, ...args)
  assert.equal(git("diff", "--cached", "--name-only"), "banner.ts\nfooter.ts")
  assert.equal(git("write-tree"), patch.tree)
  assert.equal(git("show", ":banner.ts"), "export const title = 1")
  assert.equal(git("show", ":footer.ts"), "export const footer = 2")
  assert.equal(compose("exec", "-T", "workflow", "git", "-C", "/workspace", "status", "--porcelain"), "")
  assert.equal(compose("exec", "-T", "workflow", "cat", "/workspace/banner.ts"), "export const title = 0")
  assert.equal(patch.verification, undefined)
  if (phase === "restored") {
    let result = await (await request(workflow, path, { method: "POST", headers: client, body: { action: "test" } })).json()
    for (let attempt = 0; result.verification?.status === "running" && attempt < 120; attempt++) {
      await delay(250)
      result = await current()
    }
    assert.equal(result.verification?.status, "passed", result.verification?.failure)
    assert.equal(result.diff, patch.diff)
    assert.equal(result.tree, patch.tree)
    console.log("Restored Workflow accepted the retained patch and checked its staged TypeScript")
  }
}

async function verify() {
  const containers = ["web", "workflow"].map((name) => compose("ps", "--quiet", name))
  for (const id of containers) assert.match(id, /^[a-f0-9]{12,64}$/)
  await Promise.all([page(web), page(workflow)])
  const health = await (await request(workflow, "/health")).json()
  assert.equal(health.status, "ok")
  const repository = await (await request(workflow, "/api/efp/repository", { headers: client })).json()
  assert.equal(repository.branch, "develop")
  assert.equal(health.revision, process.env.GITHUB_SHA)
  const { headers, scope } = await pair()
  const state = phase === "before" ? await create(headers, repository) : JSON.parse(await readFile(stateFile, "utf8"))
  if (phase !== "before") {
    if (phase === "restored") assert.notEqual(scope, state.scope, "Restored browser drafts must be isolated")
    else assert.equal(scope, state.scope)
    for (const id of containers) assert.ok(!state.containers.includes(id), "Container was not recreated")
  }
  assert.equal(repository.baseRevision, state.base)
  const sessions = await (await request(web, "/api/session?" + location, { headers })).json()
  assert.ok(
    sessions.data.some((entry) => entry.id === state.sessionId),
    "Web session missing",
  )
  const file = await request(web, `/api/fs/read/compose-${state.marker}.txt?${location}`, { headers })
  assert.equal(await file.text(), state.marker)
  const run = await (await request(workflow, "/api/efp/runs/" + state.runId, { headers: client })).json()
  assert.equal(run.task, task(state.marker))
  assert.equal(run.branch, state.branch)
  const revision = compose(
    "exec",
    "-T",
    "workflow",
    "git",
    "-C",
    "/workspace",
    "rev-parse",
    "refs/heads/" + state.branch,
  )
  assert.equal(revision, state.base)
  if (phase !== "before") await verifyPatch(state)
  if (phase === "before") await writeFile(stateFile, JSON.stringify({ ...state, containers, scope }), { flag: "wx" })
  console.log(`Compose ${phase}: both clients, pairing, session, file, Workflow run and Git branch verified`)
}

if (phase === "binding") {
  const { verifyBinding } = await import("./docker/verify-binding.mjs")
  await verifyBinding({ compose, request, pair, create, web, workflow, client, location })
} else if (phase === "access") {
  const { verifyAccess } = await import("./docker/verify-access.mjs")
  await verifyAccess({ compose, request, pair, workflow, web, client })
} else await verify()
