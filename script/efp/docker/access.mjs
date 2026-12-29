import { execFileSync } from "node:child_process"
import { webOrigin } from "../../../packages/app/src/runtime/platform/efp-web-origin.ts"
import { localEngine, projectName } from "./engine.mjs"
import { checkout, root, target } from "./target.mjs"

const [service, project, source, ...rest] = process.argv.slice(2)
const origin = rest.length === 2 && rest[0] === "--origin" ? rest[1] : undefined
const helper = ["/usr/local/bin/node", "/opt/efp/script/efp/docker/access-input.mjs", service]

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
    (rest.length &&
      (service !== "web" ||
        source !== "--stdin" ||
        !origin?.startsWith("https://") ||
        origin.length > 300 ||
        webOrigin(origin) !== origin)) ||
    !(
      (source === "--stdin" && !process.stdin.isTTY) ||
      (source === "--windows" && service === "web" && process.platform === "win32" && process.versions.bun)
    )
  ) {
    console.error(
      "Usage: node script/efp/docker/access.mjs web|workflow PROJECT --stdin [--origin https://HOST for Web only]. Local Web on Windows also accepts --windows under Bun.",
    )
    process.exitCode = 1
    return
  }
  let failure = "Expected a trusted local Docker engine, matching checkout and one running EFP service."
  try {
    const sha = checkout()
    const { docker, env, host } = localEngine(root)
    const pinned = target(docker, service, project, { origin })
    failure = "The service is not waiting for input from this revision. Check the operator flag and startup status."
    const [revision, boot, address, ...extra] = docker("exec", pinned.id, ...helper).split(" ")
    if (revision !== sha || !/^[a-f0-9-]{36}$/.test(boot) || address !== origin || extra.length) throw new Error()
    failure = "No local registration or invalid input size. Supply JSON up to 32768 bytes."
    const input = await readInput()
    try {
      if (!input.length || input.length > 32768) throw new Error()
      failure = "Container or revision changed. Nothing sent."
      if (JSON.stringify(target(docker, service, project, { origin })) !== JSON.stringify(pinned) || checkout() !== sha)
        throw new Error()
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
