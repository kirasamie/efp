import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { localEnvironment, projectName } from "./engine.mjs"
import { sameSource } from "./workspace.mjs"

export const root = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)))

/** Require a trusted checkout. A working directory, image tag or Compose label alone is insufficient. */
export function checkout() {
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
    git(
      "status",
      "--porcelain",
      "--",
      "compose.yaml",
      "compose.projects.yaml",
      "compose.web-updates.yaml",
      "compose.web-https.yaml",
      "packages/app/src/runtime/platform/efp-web-origin.ts",
      "script/efp/dev.mjs",
      "script/efp/docker",
      "packages/core/script/efp",
      "packages/cli/src/services/efp-broker-bootstrap.ts",
      "packages/cli/src/services/efp-desktop-model.ts",
      "packages/schema/src/efp-web.ts",
      "packages/desktop/src/main/efp-provider",
      "packages/schema/src/efp-desktop-provider.ts",
      "packages/schema/src/efp-desktop-runtime.ts",
      "packages/schema/src/efp-workflow-budget.ts",
      "packages/util/src/efp-budget.ts",
    )
  )
    throw new Error()
  return sha
}

/** docker exec inherits the container environment. Reject loader options and custom command overrides. */
function verifyEnvironment(service, original, actual, preview, origin, projectMount) {
  const ordinary = preview && service === "workflow" && actual.includes("EFP_OPERATOR_INPUT=0")
  const expected = new Set([...original, ordinary ? "EFP_OPERATOR_INPUT=0" : "EFP_OPERATOR_INPUT=1"])
  if (!expected.has("EFP_CONTAINER_SERVICE=" + service)) throw new Error()
  if (projectMount?.Type === "bind") {
    const prefix = "EFP_WORKSPACE_BIND="
    const source = actual.find((item) => item.startsWith(prefix))
    if (!source || !sameSource(source.slice(prefix.length), projectMount.Source)) throw new Error()
    expected.add(source)
  }
  if (service === "workflow") {
    const repo = actual.find((item) => item.startsWith("EFP_WORKFLOW_GITHUB_REPO="))
    if (!repo || !/^EFP_WORKFLOW_GITHUB_REPO=(?:[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100})?$/i.test(repo))
      throw new Error()
    expected.add(repo)
    expected.add("EFP_WORKFLOW_REPO=/workspace")
    expected.add("EFP_WORKFLOW_DB=/data/runs.sqlite")
    expected.add("EFP_WORKFLOW_WORKTREES=/data/worktrees")
    expected.add("EFP_WORKFLOW_WEB_ORIGIN=http://127.0.0.1:4176")
    expected.add(
      'EFP_WORKFLOW_TEST_COMMANDS_JSON=[{"label":"Staged syntax and Bun test bindings","command":"node","args":["/opt/efp/script/efp/verify-staged.mjs"]}]',
    )
  } else {
    if (origin) expected.add("EFP_WEB_HTTPS_ORIGIN=" + origin)
    if (actual.includes("EFP_WEB_UPDATES=1")) expected.add("EFP_WEB_UPDATES=1")
  }
  for (const pair of actual) if (!expected.delete(pair)) throw new Error()
  if (expected.size) throw new Error()
}

/** Pin the exact running service, image and boot before reading credentials, then recheck before sending. */
export function target(docker, service, project, { preview = false, origin } = {}) {
  if (!projectName.test(project) || !["web", "workflow"].includes(service)) throw new Error()
  const port = service === "web" ? "4319" : "4176"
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
  verifyEnvironment(
    service,
    original,
    variables,
    preview,
    origin,
    mounts.find((mount) => mount.Destination === "/workspace"),
  )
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
