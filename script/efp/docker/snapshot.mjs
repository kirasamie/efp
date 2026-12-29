import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, realpath, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import { finish, makeKey, pack, verify, SnapshotError } from "./archive.mjs"
import { localEngine, projectName } from "./engine.mjs"
import { sameSource, workspaceId } from "./workspace.mjs"

const root = await realpath(fileURLToPath(new URL("../../../", import.meta.url)))
const [operation, project, location, secret, ...extra] = process.argv.slice(2)
const confirmLegacy = operation === "restore-data" && extra.length === 1 && extra[0] === "--confirm-legacy"
const services = ["web", "workflow"]
const mounts = { data: "/data", project: "/workspace" }
const allVolumes = services.flatMap((service) => Object.keys(mounts).map((suffix) => service + "-" + suffix))
const dataOnly = operation === "backup-data" || operation === "restore-data"
const volumes = dataOnly ? services.map((service) => service + "-data") : allVolumes
const volumeName = (volume) => project + "_" + volume
let engine
const docker = (...args) => engine.docker(...args)
const run = [
  "run",
  "--rm",
  "--pull",
  "never",
  "--network",
  "none",
  "--read-only",
  "--user",
  "1000:1000",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--log-driver",
  "none",
]

function inside(base, path) {
  const part = relative(base, path)
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep)
}

/** Require caller-selected paths outside the checkout. Never write through a link in the final component. */
async function external(input) {
  const path = resolve(input)
  if (path !== join(await realpath(dirname(path)), basename(path)) || inside(root, path))
    throw new SnapshotError("Use a local path outside the repository without links.")
  return path
}

/** Bind folders never enter the archive or the tar container. Only the operator can restore their contents. */
async function projects(folder, keyPath) {
  if (!dataOnly) return
  const paths = {}
  const ids = {}
  try {
    for (const service of services) {
      const input = process.env["EFP_" + service.toUpperCase() + "_PROJECT"]
      const path = await realpath(input)
      if (!isAbsolute(input) || !sameSource(input, path) || !(await stat(path)).isDirectory()) throw new Error()
      if (inside(path, folder) || inside(folder, path) || inside(path, keyPath) || inside(path, root)) throw new Error()
      paths[service] = path
      ids[service] = workspaceId(service, path)
    }
    if (inside(paths.web, paths.workflow) || inside(paths.workflow, paths.web)) throw new Error()
    return { paths, ids }
  } catch {
    throw new SnapshotError(
      "Set EFP_WEB_PROJECT and EFP_WORKFLOW_PROJECT to distinct original folders. Keep backups and keys outside them.",
    )
  }
}

function revision(image) {
  const sha = docker(
    ...run,
    "--entrypoint",
    "sh",
    image,
    "-c",
    "test -d /snapshot && test -f script/efp/docker/snapshot.mjs && cat /opt/efp/.revision || echo unsupported",
  )
  if (sha === "unsupported") throw new SnapshotError("Old EFP image. Back up the volumes manually before upgrading.")
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new SnapshotError("Invalid EFP image revision.")
  return sha
}

/** Only use local named volumes owned by this exact Compose project. */
function checkVolume(volume, owner) {
  const name = volumeName(volume)
  const [info] = JSON.parse(docker("volume", "inspect", name))
  if (
    info.Name !== name ||
    info.Driver !== "local" ||
    Object.keys(info.Options ?? {}).length ||
    info.Labels?.["com.docker.compose.project"] !== project ||
    info.Labels?.["com.docker.compose.volume"] !== volume ||
    (owner && info.Labels?.["io.efp.restore"] !== owner)
  )
    throw new SnapshotError("Unexpected volume ownership for " + volume)
  if (docker("ps", "--quiet", "--filter", "volume=" + name))
    throw new SnapshotError("Volume is in use. Stop all writers first.")
}

/** A container may have stopped precisely because the wrong folder was mounted. Check the original data too. */
function checkBinding(image, service, binding) {
  const mount = "type=volume,source=" + volumeName(service + "-data") + ",target=/snapshot,readonly,volume-nocopy"
  const answer = docker(
    ...run,
    "--mount",
    mount,
    "--entrypoint",
    "sh",
    image,
    "-c",
    [
      "f=/snapshot/.efp-workspace-v1",
      'if [ -L "$f" ]; then echo invalid',
      'elif [ ! -e "$f" ]; then echo legacy',
      'elif [ ! -f "$f" ] || [ ! -r "$f" ] || [ "$(stat -c %s "$f")" != 65 ]; then echo invalid',
      'elif [ "$(head -c 64 "$f")" != "$1" ] || [ "$(wc -l < "$f")" != 1 ]; then echo mismatch',
      'elif [ "$(stat -c %h "$f")" = 1 ]; then echo matched',
      // Permit only the second name left by an interrupted atomic publish, just like workspace.mjs.
      'elif [ "$(stat -c %h "$f")" = 2 ] && find /snapshot -maxdepth 1 -regextype posix-extended -type f -samefile "$f" -regex "/snapshot/[.]efp-workspace-v1-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}" -print -quit | grep -q "^/snapshot/"; then echo matched',
      "else echo invalid",
      "fi",
    ].join("\n"),
    "efp",
    binding,
  )
  if (answer !== "matched" && answer !== "legacy")
    throw new SnapshotError(
      "The stopped " + service + " data volume belongs to a different workspace or has an invalid record.",
    )
  if (answer === "legacy") console.warn("Legacy " + service + " data. Confirm the original workspace separately.")
  return answer === "matched" ? binding : null
}

/** Require stopped containers with the expected mounts. Recheck their identity and stop time after archiving. */
function source(bind) {
  const state = []
  for (const service of services) {
    const id = docker("compose", "-f", "compose.yaml", "-p", project, "ps", "--all", "--quiet", service)
    if (!/^[0-9a-f]{12,64}$/.test(id)) throw new SnapshotError("Expected one stopped container for " + service)
    const details = docker(
      "container",
      "inspect",
      "--format",
      "{{.State.Status}} {{.State.FinishedAt}} {{.Image}} {{json .Mounts}}",
      id,
    )
    if (!/^exited \S+ sha256:[0-9a-f]{64} /.test(details))
      throw new SnapshotError("Run docker compose stop before backup.")
    const [, stopped, image] = details.split(" ")
    const links = JSON.parse(details.slice(details.indexOf("[")))
    for (const [suffix, target] of Object.entries(mounts)) {
      const volume = service + "-" + suffix
      const link = links.find((item) => item.Destination === target)
      if (bind && suffix === "project") {
        if (link?.Type !== "bind" || !sameSource(bind.paths[service], link.Source))
          throw new SnapshotError("The stopped " + service + " container does not match the expected bind folder.")
        continue
      }
      if (link?.Type !== "volume" || link.Name !== volumeName(volume))
        throw new SnapshotError(
          "Unexpected volume for " + volume + ". Use backup-data only with two bind-mounted projects.",
        )
      checkVolume(volume)
    }
    state.push({ service, id, stopped, image })
  }
  return state
}

/** Tar runs without a network or host bind mounts. Only an authenticated archive can write to a fresh volume. */
async function transfer(image, volume, stream, consume) {
  const mount = "type=volume,source=" + volumeName(volume) + ",target=/snapshot"
  const scope = createHash("sha256").update("/workspace").digest("hex").slice(0, 32)
  const exclude = volume === "web-data" ? ["--exclude=./share/EFP/web/" + scope + "/browser-scope"] : []
  const args = stream
    ? ["-i", "--mount", mount, "--entrypoint", "tar", image, "-C", "/snapshot", "--no-same-owner", "-xzpf", "-"]
    : [
        "--mount",
        mount + ",readonly,volume-nocopy",
        "--entrypoint",
        "tar",
        image,
        "-C",
        "/snapshot",
        ...exclude,
        "-czf",
        "-",
        ".",
      ]
  const child = spawn("docker", ["--host", engine.host, ...run, ...args], {
    env: engine.env,
    windowsHide: true,
    stdio: stream ? ["pipe", "ignore", "ignore"] : ["ignore", "pipe", "ignore"],
  })
  const done = once(child, "close")
  try {
    const [result, [code]] = await Promise.all([stream ? pipeline(stream, child.stdin) : consume(child.stdout), done])
    if (code !== 0) throw new SnapshotError("Volume transfer failed for " + volume)
    return result
  } catch (error) {
    child.kill()
    await done.catch(() => {})
    throw error
  }
}

async function backup(folder, keyPath, bind) {
  const state = source(bind)
  const sha = revision(state[0].image)
  if (revision(state[1].image) !== sha) throw new SnapshotError("The Web and Workflow revisions differ.")
  const bindings = {}
  for (const { service, image } of state)
    bindings[service] = checkBinding(image, service, bind ? bind.ids[service] : workspaceId(service))
  await mkdir(folder, { mode: 0o700 })
  const key = await makeKey(keyPath)
  const parts = {}
  for (const volume of volumes) {
    parts[volume] = await transfer(state[0].image, volume, undefined, (output) => pack(folder, key, volume, output))
  }
  if (JSON.stringify(source(await projects(folder, keyPath))) !== JSON.stringify(state))
    throw new SnapshotError("A container changed during backup.")
  await finish(folder, key, sha, parts, bind ? bindings : undefined)
  console.log(
    "EFP backup complete.",
    bind ? "Two data volumes only. Save both project folders separately. Revision" : "Four volumes at",
    sha,
    "Keep the key separately.",
  )
}

/** A target must be wholly new. A failed transfer never replaces or removes a previous project. */
async function restore(folder, keyPath, bind) {
  const archive = await verify(folder, keyPath, volumes, bind?.ids, confirmLegacy)
  const existing = new Set(docker("volume", "ls", "--quiet").split(/\r?\n/))
  if (
    allVolumes.some((volume) => existing.has(volumeName(volume))) ||
    docker("ps", "--all", "--quiet", "--filter", "label=com.docker.compose.project=" + project)
  )
    throw new SnapshotError("Restore requires a new Compose project name. Existing volumes are never replaced.")
  const images = services.map((service) => docker("image", "inspect", "--format", "{{.Id}}", project + "-" + service))
  for (const image of images) {
    if (revision(image) !== archive.revision)
      throw new SnapshotError("Build both destination images at " + archive.revision)
  }
  const owner = randomUUID()
  for (const volume of volumes) {
    docker(
      "volume",
      "create",
      "--label",
      "com.docker.compose.project=" + project,
      "--label",
      "com.docker.compose.volume=" + volume,
      "--label",
      "io.efp.restore=" + owner,
      volumeName(volume),
    )
    checkVolume(volume, owner)
    await transfer(images[0], volume, archive.unpack(volume))
  }
  if (bind) {
    console.log(
      "EFP restore complete. Two fresh data volumes at",
      archive.revision,
      "Verify both project folders and use compose.projects.yaml. No host files were restored.",
    )
    return
  }
  console.log(
    "EFP restore complete. Four fresh volumes at",
    archive.revision,
    "Start with docker compose -p",
    project,
    "up -d --no-build --wait",
  )
}

async function main() {
  if (
    !["backup", "restore", "backup-data", "restore-data"].includes(operation) ||
    !project ||
    !projectName.test(project) ||
    !location ||
    !secret ||
    (extra.length && !confirmLegacy)
  )
    throw new SnapshotError(
      "Usage: node script/efp/docker/snapshot.mjs backup|restore|backup-data|restore-data PROJECT FOLDER KEY_FILE [--confirm-legacy]",
    )
  try {
    engine = localEngine(root)
  } catch {
    throw new SnapshotError("EFP requires a local Docker Engine socket and a working Docker CLI.")
  }
  const folder = await external(location)
  const keyPath = await external(secret)
  if (inside(folder, keyPath)) throw new SnapshotError("Store the key separately from the snapshot.")
  const bind = await projects(folder, keyPath)
  if (operation === "backup" || operation === "backup-data") return backup(folder, keyPath, bind)
  if ((await realpath(folder)) !== folder) throw new SnapshotError("Invalid snapshot directory.")
  return restore(folder, keyPath, bind)
}

main().catch((error) => {
  if (error instanceof SnapshotError) console.error(error.message)
  else if (error.name === "OperationError") console.error("Wrong key or damaged EFP snapshot.")
  else if (error.code === "ENOENT") console.error("Missing EFP snapshot, key, directory or executable.")
  else if (error.code === "EEXIST") console.error("Choose a new snapshot directory and a new key file.")
  else console.error("EFP snapshot failed. Check Docker, file permissions, inputs and free space.")
  process.exitCode = 1
})
