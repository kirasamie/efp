import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp } from "node:fs/promises"
import { join } from "node:path"

// Never use working projects or host credentials. This phase runs on a disposable Linux runner.
export async function verifyBinding({ compose, request, pair, web, location }) {
  const env = process.env
  const project = "efp-ci-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT
  assert.equal(env.GITHUB_ACTIONS, "true")
  assert.equal(process.platform, "linux")
  assert.equal(env.COMPOSE_PROJECT_NAME, project)
  const base = await mkdtemp(join(env.RUNNER_TEMP, "efp-folders-"))
  const a = join(base, "source A")
  const b = join(base, "B")
  const other = join(base, "workflow")
  for (const path of [a, b, other]) await mkdir(path, { mode: 0o755 })
  env.COMPOSE_FILE = "compose.yaml:compose.projects.yaml"
  env.EFP_WEB_PROJECT = a
  env.EFP_WORKFLOW_PROJECT = other

  const run = ["run", "--rm", "--no-deps", "-T"]
  function deny(reason, service, ...args) {
    const cmd = spawnSync("docker", ["compose", ...run, service, ...args], { encoding: "utf8", timeout: 30000 })
    const output = cmd.stdout + cmd.stderr
    assert.ok(cmd.status === 78 && output.includes(reason), "Expected storage refusal for " + service)
    assert.ok(!output.includes(base), "Unexpected host path in service diagnostics")
  }
  // Existing named data must not be used by a different mount. The regular backup and restore run next.
  for (const name of ["web", "workflow"]) deny("EFP workspace mismatch", name)

  // A fresh disposable project represents a legacy bind installation without a workspace record.
  const isolated = project + "-bound"
  execFileSync("docker", ["image", "tag", project + "-web", isolated + "-web"])
  env.COMPOSE_PROJECT_NAME = isolated
  compose(...run, "--entrypoint", "sh", "web", "-ec", "printf 'legacy' > /data/previous")
  deny("EFP found unbound data", "web")
  compose(...run, "web", "adopt-workspace")
  const start = () =>
    execFileSync(
      "docker",
      ["compose", "up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "120", "web"],
      { timeout: 140000, stdio: "pipe" },
    )
  start()
  assert.equal(compose("exec", "-T", "web", "cat", "/data/previous"), "legacy")
  const first = await pair()
  const { data } = await (
    await request(web, "/api/session", { method: "POST", headers: first.headers, body: { title: randomUUID() } })
  ).json()
  assert.match(data.id, /^ses_[\w-]+$/)
  compose("stop", "--timeout", "15", "web")

  env.EFP_WEB_PROJECT = b
  deny("EFP workspace mismatch", "web")
  deny("EFP workspace mismatch", "web", "adopt-workspace")
  env.COMPOSE_FILE = "compose.yaml"
  deny("EFP workspace mismatch", "web")
  env.COMPOSE_FILE = "compose.yaml:compose.projects.yaml"
  env.EFP_WEB_PROJECT = a
  start()
  const second = await pair()
  assert.equal(second.scope, first.scope)
  const list = await (await request(web, "/api/session?" + location, { headers: second.headers })).json()
  assert.ok(
    list.data.some((e) => e.id === data.id),
    "Missing original conversation",
  )
  assert.ok(!compose("logs", "--no-color", "web").includes(base), "Unexpected project path in Web logs")
  compose("stop", "--timeout", "15", "web")
  console.log(
    "Workspace binding verified: legacy adoption, both services isolated, folder and volume switches refused, original session restored",
  )
}
