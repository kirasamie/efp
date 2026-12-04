import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { delimiter, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repo = fileURLToPath(new URL("../../", import.meta.url))

/** Uses the EFP workspace wrapper when present and the checkout for standalone clones. */
function workspaceRoot() {
  const parent = resolve(repo, "..")

  try {
    const manifest = JSON.parse(readFileSync(resolve(parent, "package.json"), "utf8"))
    if (manifest?.name === "efp-local-workspace") return parent
  } catch {
    // A standalone clone has no EFP wrapper.
  }

  return repo
}

const workspace = workspaceRoot()
const localBin = resolve(workspace, ".tools/node_modules/bun/bin")
const localBun = ["bun.exe", "bun"].map((name) => resolve(localBin, name)).find(existsSync)
const env = { ...process.env, EFP_WORKSPACE_ROOT: workspace }

if (localBun) {
  const pathKey =
    process.platform === "win32" ? (Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "Path") : "PATH"
  env[pathKey] = [localBin, env[pathKey]].filter(Boolean).join(delimiter)
}

const envFile = resolve(workspace, ".local/provider.env")
const args = process.argv.slice(3)
const caller = process.env.INIT_CWD || process.cwd()
const modes = {
  client: [
    ...(existsSync(envFile) ? [`--env-file=${envFile}`] : []),
    "script/efp/launch.ts",
    ...args.map((path) => resolve(caller, path)),
  ],
  server: [
    ...(existsSync(envFile) ? [`--env-file=${envFile}`] : []),
    "packages/core/script/efp/workflow-server.ts",
    ...args,
  ],
  workflow: ["run", "--cwd", "packages/app", "dev:workflow", ...args],
  "workflow-build": ["run", "--cwd", "packages/app", "build:workflow", ...args],
  test: [
    "--cwd",
    "packages/core",
    "test",
    "../../script/efp/launch.test.ts",
    "./script/efp/regression.test.ts",
    "./script/efp/workflow-server.test.ts",
    "./script/efp/workflow/git-start.test.ts",
    "./script/efp/workflow/run-history.test.ts",
    "./script/efp/workflow/run-events.test.ts",
    "./script/efp/workflow/run-report.test.ts",
    "./script/efp/workflow/run-clarification.test.ts",
    "./script/efp/workflow/github-pr-service.test.ts",
    "./script/efp/workflow/github-pr-http.test.ts",
    "./script/efp/workflow/provider-text.test.ts",
    "./script/efp/workflow/provider-flow.test.ts",
    "./script/efp/workflow/provider-observation.test.ts",
    "./script/efp/workflow/routing-policy.test.ts",
    "./script/efp/workflow/routing-http.test.ts",
    "./script/efp/workflow/research-flow.test.ts",
    "./script/efp/workflow/research-provider.test.ts",
    "./script/efp/workflow/desktop-trace-source.test.ts",
    "./script/efp/workflow/desktop-trace-flow.test.ts",
    "../app/efp-workflow/ui/routing-preview-machine.test.ts",
    "../app/efp-workflow/ui/run-clarification-machine.test.ts",
    "../app/efp-workflow/model/mvp-roadmap.test.ts",
    ...args,
  ],
}
/** Runs a pinned workspace command from the checkout and propagates its exit code. */
function runBun(command, childEnv = env) {
  const result = spawnSync(localBun ?? "bun", command, { cwd: repo, env: childEnv, stdio: "inherit" })
  if (result.error?.code === "ENOENT")
    console.error("Bun not found. Install the native Bun executable and add it to PATH.")
  else if (result.error) console.error(result.error.message)
  return result.status ?? 1
}

/** Starts source Desktop with a persistent profile separate from installed OpenCode. */
function runDesktop() {
  return runBun(["run", "--cwd", "packages/desktop", "dev", "--build-server", ...args], {
    ...env,
    OPENCODE_EFP_DESKTOP: "1",
    OPENCODE_DESKTOP_TEST_ROOT: resolve(caller, env.OPENCODE_DESKTOP_TEST_ROOT || resolve(workspace, ".local/desktop")),
    OPENCODE_DESKTOP_REUSE_SERVER: "0",
    OPENCODE_DESKTOP_ISOLATED_SERVER: "1",
    OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION: "1",
  })
}

/** Packs Windows Desktop only after the matching CLI has been built from this checkout. */
function buildDesktop() {
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) {
    console.error("The EFP Desktop build requires native Windows x64 or arm64.")
    return 1
  }

  const desktopTarget = `windows-${process.arch}`
  const cliTarget = process.arch === "x64" ? "windows-x64-baseline" : desktopTarget
  const buildEnv = { ...env, OPENCODE_CHANNEL: "dev", OPENCODE_DESKTOP_APP: "" }
  const cliResult = runBun(["run", "--cwd", "packages/cli", "build", "--skip-install"], {
    ...buildEnv,
    OPENCODE_CHANNEL: "efp",
    OPENCODE_VERSION: `0.0.0-efp-${Date.now()}`,
    OPENCODE_TARGET: cliTarget,
  })
  if (cliResult !== 0) return cliResult

  const cli = resolve(repo, "packages/cli/dist", `cli-${cliTarget}`, "bin/opencode.exe")
  if (!existsSync(cli)) {
    console.error(`Expected the fork CLI at ${cli}. Desktop was not packaged.`)
    return 1
  }

  const desktopEnv = { ...buildEnv, OPENCODE_TARGET: desktopTarget, OPENCODE_EFP_DESKTOP: "1" }
  const desktopResult = runBun(["run", "--cwd", "packages/desktop", "build"], desktopEnv)
  if (desktopResult !== 0) return desktopResult
  return runBun(["run", "--cwd", "packages/desktop", "pack"], desktopEnv)
}

const mode = process.argv[2]
if (mode === "desktop") process.exitCode = runDesktop()
else if (mode === "desktop-build") process.exitCode = buildDesktop()
else {
  const cmd = modes[mode]
  if (!Array.isArray(cmd)) throw new Error("Expected client, desktop, desktop-build, server, workflow, workflow-build or test")
  process.exitCode = runBun(cmd)
}
