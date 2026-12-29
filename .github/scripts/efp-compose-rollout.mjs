import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { composeFeed, readComposePointer, stageComposeClient } from "../../packages/core/script/efp/web/compose-feed.ts"
import { inspectWebBuild } from "../../packages/core/script/efp/web/release.ts"

// Test the local transport on disposable CI volumes. Neither commit is published or selected as a main release.
const env = process.env
assert.equal(env.GITHUB_ACTIONS, "true")
assert.equal(env.GITHUB_EVENT_NAME, "pull_request")
assert.equal(env.COMPOSE_PROJECT_NAME, "efp-ci-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT + "-restored")
assert.equal(env.COMPOSE_FILE, "compose.yaml:compose.web-updates.yaml")
const candidate = env.WEB_CANDIDATE
const image = env.GITHUB_SHA
assert.match(candidate, /^[a-f0-9]{40}$/)
assert.match(image, /^[a-f0-9]{40}$/)
assert.notEqual(candidate, image)
assert.equal(await readComposePointer(composeFeed), undefined)
const folder = join(env.RUNNER_TEMP, "web-candidate")
const head = () => execFileSync("git", ["-C", folder, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
assert.equal(head(), candidate)
const { manifest } = await inspectWebBuild(join(folder, "dist/efp-web/releases", candidate), candidate)
const zip = await readFile(join(env.RUNNER_TEMP, "client.zip"))
const sha256 = createHash("sha256").update(zip).digest("hex")

function compose(code, ...args) {
  const cmd = spawnSync("docker", ["compose", ...args], { encoding: "utf8", timeout: 75000 })
  assert.equal(cmd.status, code, "Unexpected Compose result from " + args[0] + "/" + (args[3] ?? ""))
  return cmd.stdout.trim()
}
const status = (code, ...args) => JSON.parse(compose(code, "exec", "-T", "web", "efp-web-status", ...args))
const host = "http://127.0.0.1:4319"
const state = JSON.parse(await readFile(join(env.RUNNER_TEMP, "efp-compose-state.json"), "utf8"))
const container = compose(0, "ps", "--quiet", "web")
assert.match(container, /^[a-f0-9]{12,64}$/)
const pairing = await fetch(host + "/efp/pair", {
  method: "POST",
  redirect: "error",
  proxy: false,
  signal: AbortSignal.timeout(10000),
  headers: { origin: host, authorization: "Bearer " + compose(0, "exec", "-T", "web", "efp-pair") },
})
assert.equal(pairing.status, 200)
const { proof } = await pairing.json()
const cookie = pairing.headers.getSetCookie()[0]?.split(";")[0]
assert.ok(cookie && proof)
async function read(path) {
  const r = await fetch(host + path, {
    headers: { cookie, "x-efp-session": proof, origin: host },
    redirect: "error",
    proxy: false,
    signal: AbortSignal.timeout(12000),
  })
  assert.equal(r.status, 200)
  return r
}
async function live(revision) {
  assert.ok(compose(0, "ps", "--quiet", "web") === container, "The Web container changed")
  const data = await (await read("/efp/session")).json()
  assert.equal(data.revision, revision)
  const location = "?location%5Bdirectory%5D=%2Fworkspace"
  const list = await (await read("/api/session" + location)).json()
  assert.ok(
    list.data.some((e) => e.id === state.sessionId),
    "Missing restored session",
  )
  const file = await read("/api/fs/read/compose-" + state.marker + ".txt" + location)
  assert.ok((await file.text()) === state.marker, "Missing restored file")
  return data.history.id
}

const start = status(0)
assert.equal(start.channel, "empty")
assert.equal(start.revision, image)
const history = await live(image)
const proposal = await stageComposeClient(
  { revision: candidate, manifest, bytes: zip.length, sha256 },
  zip,
  async () => head() === candidate,
)
const prefix = "docker compose exec -T web efp-web-status "
assert.equal(proposal.checkCommand, prefix + candidate + " " + manifest)
const selected = status(0, candidate, manifest)
assert.equal(selected.channel, "ready")
assert.equal(selected.server, image)
assert.equal(selected.revision, candidate)
assert.ok(selected.confirmed)
assert.equal(await live(candidate), history)
assert.equal(status(2, image, manifest).confirmed, false)
assert.equal(status(2, candidate, "0".repeat(64)).confirmed, false)

const archive = join(composeFeed, sha256 + ".zip")
const moved = join(composeFeed, "temporarily-absent.zip")
await rename(archive, moved)
try {
  const missing = status(2, candidate, manifest)
  assert.equal(missing.channel, "unavailable")
  assert.equal(missing.confirmed, false)
  assert.equal(await live(candidate), history)
} finally {
  await rename(moved, archive)
}
assert.ok(status(0, candidate, manifest).confirmed)

const pointer = join(composeFeed, "current.json")
const original = join(composeFeed, "original-ci.json")
await rename(pointer, original)
try {
  await writeFile(pointer, "{", { flag: "wx" })
  const failed = status(2, candidate, manifest)
  assert.equal(failed.channel, "unavailable")
  assert.equal(failed.confirmed, false)
  assert.equal(await live(candidate), history)
} finally {
  await rename(original, pointer)
}
const rollback = JSON.parse(
  execFileSync("node", ["script/efp/dev.mjs", "web-rollback", "--compose"], { encoding: "utf8", timeout: 90000 }),
)
assert.equal(rollback.checkCommand, prefix + "bundled")
const returned = status(0, "bundled")
assert.equal(returned.revision, image)
assert.ok(returned.confirmed)
assert.equal(await live(image), history)
console.log("Live Web delivery verified", image, candidate, "bundled, one container, unchanged session and file")
console.log("Unconfirmed Web delivery rejected for wrong revision, manifest, missing archive and unreadable pointer")
