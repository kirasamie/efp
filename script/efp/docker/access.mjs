import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { localEngine, localEnvironment, projectName } from "./engine.mjs"

const root = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)))
const [service, project, source, ...rest] = process.argv.slice(2)
const port = service === "web" ? "4319" : "4176"
const helper = ["/usr/local/bin/node", "/opt/efp/script/efp/docker/access-input.mjs", service]

/** Require a trusted checkout. A working directory, image tag or Compose label alone is insufficient. */
function checkout() {
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "safe.directory=" + root.replaceAll("\\", "/"),
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.autocrlf=false",
        ...args,
      ],
      {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10000,
        env: {
          ...localEnvironment(),
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        },
      },
    ).trim()
  const sha = git("rev-parse", "--verify", "HEAD")
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    git("status", "--porcelain", "--", "compose.yaml", "script/efp/docker", "packages/core/script/efp")
  )
    throw new Error()
  return sha
}

/** docker exec inherits the container environment. Reject loader options and custom command overrides. */
function verifyEnvironment(original, actual) {
  const expected = new Set([...original, "EFP_OPERATOR_INPUT=1"])
  if (service === "workflow") {
    expected.add("EFP_WORKFLOW_REPO=/workspace")
    expected.add("EFP_WORKFLOW_DB=/data/runs.sqlite")
    expected.add("EFP_WORKFLOW_WORKTREES=/data/worktrees")
    expected.add("EFP_WORKFLOW_WEB_ORIGIN=http://127.0.0.1:4176")
    expected.add(
      'EFP_WORKFLOW_TEST_COMMANDS_JSON=[{"label":"Staged syntax and Bun test bindings","command":"node","args":["/opt/efp/script/efp/verify-staged.mjs"]}]',
    )
  } else if (actual.includes("EFP_WEB_UPDATES=1")) expected.add("EFP_WEB_UPDATES=1")
  for (const pair of actual) if (!expected.delete(pair)) throw new Error()
  if (expected.size) throw new Error()
}

/** Pin the exact running service, image and boot before reading credentials, then recheck before sending. */
function target(docker) {
  const id = docker(
    "ps",
    "--no-trunc",
    "--quiet",
    "--filter",
    "label=com.docker.compose.project=" + project,
    "--filter",
    "label=com.docker.compose.service=" + service,
  )
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error()
  const fields = [
    "Id",
    "Image",
    "State.Status",
    "State.StartedAt",
    "Config.Labels",
    "Config.User",
    "Config.Entrypoint",
    "Config.Env",
    "Config.WorkingDir",
    "Config.Cmd",
    "HostConfig.ReadonlyRootfs",
    "HostConfig.Privileged",
    "HostConfig.Tmpfs",
    "Mounts",
    "NetworkSettings.Ports",
  ]
  const line = fields.map((name) => "{{json ." + name + "}}").join("\n")
  const [
    full,
    image,
    status,
    started,
    labels,
    user,
    entrypoint,
    variables,
    cwd,
    args,
    readOnly,
    privileged,
    tmpfs,
    mounts,
    ports,
  ] = docker("container", "inspect", "--format", line, id)
    .split(/\r?\n/)
    .map((part) => JSON.parse(part))
  const label = (name) => labels["com.docker.compose." + name]
  const published = ports[port + "/tcp"]
  if (
    full !== id ||
    status !== "running" ||
    !started ||
    !readOnly ||
    privileged ||
    user !== "node" ||
    cwd !== "/opt/efp" ||
    label("project") !== project ||
    label("service") !== service ||
    label("oneoff")?.toLowerCase() !== "false" ||
    JSON.stringify(entrypoint) !== '["/bin/sh","script/efp/docker/start.sh"]' ||
    JSON.stringify(args) !== JSON.stringify([service]) ||
    Object.keys(ports).length !== 1 ||
    published?.length !== 1 ||
    published[0].HostIp !== "127.0.0.1" ||
    published[0].HostPort !== port ||
    Object.keys(tmpfs ?? {}).some((path) => path !== "/tmp") ||
    image !== docker("image", "inspect", "--format", "{{.Id}}", project + "-" + service)
  )
    throw new Error()
  const original = JSON.parse(docker("image", "inspect", "--format", "{{json .Config.Env}}", image))
  verifyEnvironment(original, variables)
  for (const mount of mounts) {
    if (mount.Type === "tmpfs" && mount.Destination === "/tmp") continue
    if (service === "web" && mount.Destination === "/run/efp-web-updates" && mount.Type === "bind" && !mount.RW)
      continue
    if (mount.Destination === "/workspace" && mount.Type === "bind") continue
    const suffix = mount.Destination === "/workspace" ? "project" : mount.Destination === "/data" ? "data" : undefined
    if (!suffix || mount.Type !== "volume" || mount.Name !== project + "_" + service + "-" + suffix) throw new Error()
  }
  if (!["/data", "/workspace"].every((path) => mounts.some((mount) => mount.Destination === path))) throw new Error()
  return { id, image, started }
}

/** Never accept secret values in argv or copy Docker credentials into the input document. */
async function readInput() {
  if (source === "--windows") {
    const { savedClients, localOrigin } = await import("../../../packages/core/script/efp/web/oauth-store.ts")
    const saved = await savedClients(new URL(localOrigin), {})
    if (Object.keys(saved).length === 0) throw new Error()
    return Buffer.from(JSON.stringify(saved))
  }
  const parts = []
  let length = 0
  for await (const part of process.stdin) {
    length += part.length
    if (length > 32768) throw new Error()
    parts.push(part)
  }
  return Buffer.concat(parts)
}

async function main() {
  if (
    !["web", "workflow"].includes(service) ||
    !project ||
    !projectName.test(project) ||
    rest.length ||
    !(
      (source === "--stdin" && !process.stdin.isTTY) ||
      (source === "--windows" && service === "web" && process.platform === "win32" && process.versions.bun)
    )
  ) {
    console.error(
      "Usage: node script/efp/docker/access.mjs web|workflow PROJECT --stdin (redirect JSON). Web on Windows also accepts --windows under Bun.",
    )
    process.exitCode = 1
    return
  }
  let failure = "Expected a trusted local Docker engine, matching checkout and one running EFP service."
  try {
    const sha = checkout()
    const { docker, env, host } = localEngine(root)
    const pinned = target(docker)
    failure = "The service is not waiting for input from this revision. Check the operator flag and startup status."
    const [revision, boot] = docker("exec", pinned.id, ...helper).split(" ")
    if (revision !== sha || !/^[a-f0-9-]{36}$/.test(boot)) throw new Error()
    failure = "No local registration or invalid input size. Supply JSON up to 32768 bytes."
    const input = await readInput()
    try {
      if (!input.length || input.length > 32768) throw new Error()
      failure = "Container or revision changed. Nothing sent."
      if (JSON.stringify(target(docker)) !== JSON.stringify(pinned) || checkout() !== sha) throw new Error()
      failure = "No confirmation. Check service health before attempting another start."
      const result = execFileSync("docker", ["--host", host, "exec", "-i", pinned.id, ...helper, boot], {
        cwd: root,
        env,
        input,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        timeout: 15000,
      }).trim()
      if (result === "invalid") failure = "Incomplete or invalid registration. The service is still waiting for input."
      if (result !== "accepted") throw new Error()
      console.log("EFP access accepted for", service, "in", project, "at", sha)
    } finally {
      input.fill(0)
    }
  } catch {
    // execFileSync errors may contain subprocess output. Do not log them or input validation errors.
    console.error(failure)
    process.exitCode = 1
  }
}

await main()
