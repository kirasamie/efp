import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import { finish, makeKey, pack, verify } from "./archive.mjs"

const root = await realpath(fileURLToPath(new URL("../../../", import.meta.url)))
const [operation, project, location, secret, ...extra] = process.argv.slice(2)
const services = ["web", "workflow"]
const mounts = { data: "/data", project: "/workspace" }
const volumes = services.flatMap((service) => Object.keys(mounts).map((suffix) => service + "-" + suffix))
const volumeName = (volume) => project + "_" + volume
const env = { ...process.env }
delete env.DOCKER_CONTEXT
delete env.DOCKER_HOST
let host
const dockerOptions = {
  cwd: root,
  env,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
  encoding: "utf8",
  timeout: 30000,
}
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

/** Resolve the CLI context once without contacting a daemon. Pin every transfer to the same local socket. */
function localEndpoint() {
  if (process.env.DOCKER_HOST && process.env.DOCKER_CONTEXT) throw new Error("Ambiguous Docker context.")
  const endpoint =
    process.env.DOCKER_HOST ||
    execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
      ...dockerOptions,
      env: process.env,
    }).trim()
  const local =
    process.platform === "win32"
      ? /^npipe:\/\/\/\/\.\/pipe\/(?:docker_engine|dockerDesktopLinuxEngine)$/i
      : /^unix:\/\/\/[^/\s][^\r\n]*$/
  if (!local.test(endpoint)) throw new Error("EFP snapshots require a local Docker Engine socket.")
  return endpoint
}

function docker(...args) {
  try {
    return execFileSync("docker", ["--host", host, ...args], dockerOptions).trim()
  } catch {
    throw new Error("Docker " + args[0] + " failed. Check the local engine, project name and built EFP images.")
  }
}

function inside(base, path) {
  const part = relative(base, path)
  return !isAbsolute(part) && !/^\.\.(?:[\\/]|$)/.test(part)
}

/** Require caller-selected paths outside the checkout. Never write through a link in the final component. */
async function external(input) {
  const path = resolve(input)
  if (path !== join(await realpath(dirname(path)), basename(path)) || inside(root, path))
    throw new Error("Use a local path outside the repository without links.")
  return path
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
  if (sha === "unsupported") throw new Error("Old EFP image. Back up the volumes manually before upgrading.")
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("Invalid EFP image revision.")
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
    throw new Error("Unexpected volume ownership for " + volume)
  if (docker("ps", "--quiet", "--filter", "volume=" + name))
    throw new Error("Volume is in use. Stop all writers first.")
}

/** Require stopped containers with the expected mounts. Recheck their identity and stop time after archiving. */
function source() {
  const state = []
  for (const service of services) {
    const id = docker("compose", "-f", "compose.yaml", "-p", project, "ps", "--all", "--quiet", service)
    if (!/^[0-9a-f]{12,64}$/.test(id)) throw new Error("Expected one stopped container for " + service)
    const details = docker(
      "container",
      "inspect",
      "--format",
      "{{.State.Status}} {{.State.FinishedAt}} {{.Image}} {{json .Mounts}}",
      id,
    )
    if (!/^exited \S+ sha256:[0-9a-f]{64} /.test(details)) throw new Error("Run docker compose stop before backup.")
    const [, stopped, image] = details.split(" ")
    const links = JSON.parse(details.slice(details.indexOf("[")))
    for (const [suffix, target] of Object.entries(mounts)) {
      const volume = service + "-" + suffix
      const link = links.find((item) => item.Destination === target)
      if (link?.Type !== "volume" || link.Name !== volumeName(volume))
        throw new Error("This backup requires four named volumes. Back up bind-mounted projects separately.")
      checkVolume(volume)
    }
    state.push({ id, stopped, image })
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
  const child = spawn("docker", ["--host", host, ...run, ...args], {
    env,
    windowsHide: true,
    stdio: stream ? ["pipe", "ignore", "ignore"] : ["ignore", "pipe", "ignore"],
  })
  const done = once(child, "close")
  try {
    const [result, [code]] = await Promise.all([stream ? pipeline(stream, child.stdin) : consume(child.stdout), done])
    if (code !== 0) throw new Error("Volume transfer failed for " + volume)
    return result
  } catch (error) {
    child.kill()
    await done.catch(() => {})
    throw error
  }
}

async function backup(folder, keyPath) {
  const state = source()
  const sha = revision(state[0].image)
  if (revision(state[1].image) !== sha) throw new Error("The Web and Workflow revisions differ.")
  await mkdir(folder, { mode: 0o700 })
  const key = await makeKey(keyPath)
  const parts = {}
  for (const volume of volumes) {
    parts[volume] = await transfer(state[0].image, volume, undefined, (output) => pack(folder, key, volume, output))
  }
  if (JSON.stringify(source()) !== JSON.stringify(state)) throw new Error("A container changed during backup.")
  await finish(folder, key, sha, parts)
  console.log("EFP backup complete. Four volumes at", sha, "Keep the key separately.")
}

/** A target must be wholly new. A failed transfer never replaces or removes a previous project. */
async function restore(folder, keyPath) {
  const archive = await verify(folder, keyPath, volumes)
  const existing = new Set(docker("volume", "ls", "--quiet").split(/\r?\n/))
  if (
    volumes.some((volume) => existing.has(volumeName(volume))) ||
    docker("ps", "--all", "--quiet", "--filter", "label=com.docker.compose.project=" + project)
  )
    throw new Error("Restore requires a new Compose project name. Existing volumes are never replaced.")
  const images = services.map((service) => docker("image", "inspect", "--format", "{{.Id}}", project + "-" + service))
  for (const image of images) {
    if (revision(image) !== archive.revision) throw new Error("Build both destination images at " + archive.revision)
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
    !["backup", "restore"].includes(operation) ||
    !project ||
    !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project) ||
    !location ||
    !secret ||
    extra.length
  )
    throw new Error("Usage: node script/efp/docker/snapshot.mjs backup|restore PROJECT FOLDER KEY_FILE")
  host = localEndpoint()
  const folder = await external(location)
  const keyPath = await external(secret)
  if (inside(folder, keyPath)) throw new Error("Store the key separately from the snapshot.")
  if (operation === "backup") return backup(folder, keyPath)
  if ((await realpath(folder)) !== folder) throw new Error("Invalid snapshot directory.")
  return restore(folder, keyPath)
}

main().catch((error) => {
  console.error(error.name === "OperationError" ? "Wrong key or damaged EFP snapshot." : error.message)
  process.exitCode = 1
})
