import { execFileSync } from "node:child_process"

export const projectName = /^[a-z0-9][a-z0-9_-]{0,62}$/

/** Give local tools platform paths only. Never copy provider, GitHub or proxy credentials. */
export function localEnvironment() {
  const system =
    /^(?:path|pathext|systemroot|windir|comspec|systemdrive|home|userprofile|homedrive|homepath|appdata|localappdata|programdata|programfiles|tmp|temp|tmpdir|lang|lc_all|xdg_(?:config_home|runtime_dir))$/i
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => system.test(key)))
}

/** Resolve the context locally once and pin every transfer to that same engine socket. */
export function localEngine(root) {
  const env = localEnvironment()
  if (process.env.DOCKER_CONFIG) env.DOCKER_CONFIG = process.env.DOCKER_CONFIG
  const options = {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 30000,
  }
  if (process.env.DOCKER_HOST && process.env.DOCKER_CONTEXT) throw new Error("Ambiguous Docker context.")
  const host =
    process.env.DOCKER_HOST ||
    execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
      ...options,
      env: process.env.DOCKER_CONTEXT ? { ...env, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT } : env,
    }).trim()
  const local =
    process.platform === "win32"
      ? /^npipe:\/\/\/\/\.\/pipe\/(?:docker_engine|dockerDesktopLinuxEngine)$/i
      : /^unix:\/\/\/[^/\s][^\r\n]*$/
  if (!local.test(host)) throw new Error("EFP requires a local Docker Engine socket.")

  function docker(...args) {
    try {
      return execFileSync("docker", ["--host", host, ...args], options).trim()
    } catch {
      throw new Error("Docker " + args[0] + " failed. Check the local engine, project name and built EFP images.")
    }
  }

  return { host, env, docker }
}
