import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readdir } from "node:fs/promises"
import { join } from "node:path"

// Make the test directories as the same unprivileged user as the services. The parent stays private to this job.
async function fixtures(root, image) {
  const dir = join(root, "inputs")
  await mkdir(dir)
  await chmod(dir, 0o1733)
  try {
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--pull",
        "never",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "1000:1000",
        "--entrypoint",
        "sh",
        "--mount",
        "type=bind,source=" + dir + ",target=/workspace",
        image,
        "-ec",
        [
          "cd /workspace",
          "umask 022",
          "mkdir 'source A' B workflow",
          "git init -q -b develop workflow",
          "cd workflow",
          "echo 'export const title = 0' > banner.ts",
          "git add -- banner.ts",
          "git -c user.email=efp@localhost -c user.name=EFP commit -qm 'Add isolated bind input'",
        ].join("\n"),
      ],
      { timeout: 30000, stdio: "pipe" },
    )
  } finally {
    await chmod(dir, 0o700)
  }
  return dir
}

// Never use working projects or host credentials. This phase runs on a disposable Linux runner.
export async function verifyBinding({ compose, request, pair, create, web, workflow, client, location }) {
  const env = process.env
  const project = "efp-ci-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT
  assert.equal(env.GITHUB_ACTIONS, "true")
  assert.equal(process.platform, "linux")
  assert.equal(env.COMPOSE_PROJECT_NAME, project)
  const base = await mkdtemp(join(env.RUNNER_TEMP, "efp-folders-"))
  const inputs = await fixtures(base, project + "-workflow")
  const a = join(inputs, "source A")
  const b = join(inputs, "B")
  const other = join(inputs, "workflow")
  const archive = join(base, "archive")
  const key = join(base, "backup.key")
  const copy = project + "-copy"
  function snapshot(operation, name, reason, keyPath = key) {
    const cmd = spawnSync(process.execPath, ["script/efp/docker/snapshot.mjs", operation, name, archive, keyPath], {
      encoding: "utf8",
      timeout: 120000,
    })
    assert.ok(!cmd.stderr?.includes(base), "Unexpected host path in snapshot diagnostics")
    if (reason)
      assert.ok(cmd.status === 1 && cmd.stderr.includes(reason), "Expected " + operation + " refusal for " + reason)
    else
      assert.ok(
        cmd.status === 0 && cmd.stdout.includes("Two") && cmd.stdout.includes(env.GITHUB_SHA),
        "Expected data-only " + operation,
      )
  }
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
  for (const name of ["web", "workflow"])
    for (const dest of [isolated, copy])
      execFileSync("docker", ["image", "tag", project + "-" + name, dest + "-" + name])
  env.COMPOSE_PROJECT_NAME = isolated
  compose(...run, "--entrypoint", "sh", "web", "-ec", "printf 'legacy' > /data/previous")
  deny("EFP found unbound data", "web")
  compose(...run, "web", "adopt-workspace")
  const start = () =>
    execFileSync(
      "docker",
      ["compose", "up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "120", "web", "workflow"],
      { timeout: 140000, stdio: "pipe" },
    )
  start()
  assert.equal(compose("exec", "-T", "web", "cat", "/data/previous"), "legacy")
  const first = await pair()
  const repo = await (await request(workflow, "/api/efp/repository", { headers: client })).json()
  const state = await create(first.headers, repo)
  compose("stop", "--timeout", "15")

  env.EFP_WEB_PROJECT = b
  const wrong = spawnSync("docker", ["compose", "up", "--no-build", "--no-deps", "--exit-code-from", "web", "web"], {
    encoding: "utf8",
    timeout: 45000,
  })
  assert.ok(
    wrong.status === 78 && (wrong.stdout + wrong.stderr).includes("EFP workspace mismatch"),
    "A changed mount must stop Web",
  )
  snapshot("backup-data", isolated, "different workspace")
  assert.ok(!(await readdir(base)).includes("archive"), "Do not start a copy for a mismatched workspace")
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
    list.data.some((e) => e.id === state.sessionId),
    "Missing original conversation",
  )
  assert.ok(!compose("logs", "--no-color", "web").includes(base), "Unexpected project path in Web logs")
  compose("stop", "--timeout", "15")
  console.log(
    "Workspace binding verified: legacy adoption, both services isolated, folder and volume switches refused, original session restored",
  )
  // On Linux a backslash is an ordinary filename character. This key is inside the project.
  snapshot("backup-data", isolated, "outside them", join(a, "..\\backup.key"))
  snapshot("backup-data", isolated)
  const parts = await readdir(archive)
  assert.ok(["manifest", "web-data.0", "workflow-data.0"].every((file) => parts.includes(file)))
  assert.ok(parts.every((file) => file === "manifest" || /^(web|workflow)-data\.\d+$/.test(file)))
  snapshot("restore", copy, "requested volume set")
  env.EFP_WEB_PROJECT = b
  snapshot("restore-data", copy, "requested volume set")
  env.EFP_WEB_PROJECT = a
  snapshot("restore-data", copy)
  assert.equal(
    compose(...run, "--entrypoint", "cat", "web", "/workspace/compose-" + state.marker + ".txt"),
    state.marker,
  )
  env.COMPOSE_PROJECT_NAME = copy
  start()
  const third = await pair()
  assert.notEqual(third.scope, first.scope)
  const file = await request(web, "/api/fs/read/compose-" + state.marker + ".txt?" + location, {
    headers: third.headers,
  })
  assert.equal(await file.text(), state.marker)
  const restored = await (await request(web, "/api/session?" + location, { headers: third.headers })).json()
  assert.ok(
    restored.data.some((item) => item.id === state.sessionId),
    "Missing restored Web session",
  )
  const result = await (await request(workflow, "/api/efp/runs/" + state.runId, { headers: client })).json()
  assert.equal(result.branch, state.branch)
  assert.equal(
    compose("exec", "-T", "workflow", "git", "-C", "/workspace", "rev-parse", "refs/heads/" + state.branch),
    state.base,
  )
  compose("stop", "--timeout", "15")
  console.log(
    "Bind data recovery verified: two fresh data volumes, original Web session, new browser scope and Workflow run with its branch",
  )
}
