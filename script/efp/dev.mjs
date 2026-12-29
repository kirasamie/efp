import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { delimiter, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseEnv } from "node:util"
import { clearWorkflowEnvironment } from "../../packages/desktop/script/efp-environment.mjs"
import { demoManifest, isDemoVersion } from "./desktop-demo.mjs"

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
// The EFP wrapper owns this checkout. Respect explicit operator settings, including an intentionally empty path.
if (process.argv[2] === "server" && workspace !== repo) {
  const local = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {}
  if ((env.EFP_WORKFLOW_REPO ?? local.EFP_WORKFLOW_REPO) === undefined) env.EFP_WORKFLOW_REPO = resolve(repo)
  if (env.EFP_WORKFLOW_REPO === resolve(repo) &&
      (env.EFP_WORKFLOW_TEST_COMMANDS_JSON ?? local.EFP_WORKFLOW_TEST_COMMANDS_JSON) === undefined) {
    env.EFP_WORKFLOW_TEST_COMMANDS_JSON = JSON.stringify([{
      label: "Staged syntax and Bun test bindings", command: process.execPath, args: [resolve(repo, "script/efp/verify-staged.mjs")],
    }])
  }
}
const args = process.argv.slice(3)
const caller = process.env.INIT_CWD || process.cwd()
const modes = {
  "dependency-audit": ["--no-env-file", "--no-install", "script/efp/dependencies.mjs", ...args],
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
  "workflow-task": [
    "--no-env-file", "--no-install", "packages/core/script/efp/workflow-task.ts",
    ...args.map((path) => resolve(caller, path)),
  ],
  "workflow-pr": ["--no-env-file", "--no-install", "packages/core/script/efp/workflow-pr.ts", ...args],
  "workflow-build": ["run", "--cwd", "packages/app", "build:workflow", ...args],
  test: [
    "--cwd",
    "packages/core",
    "test",
    "../../script/efp/launch.test.ts",
    "./script/efp/regression.test.ts",
    "./script/efp/workflow-server.test.ts",
    "./script/efp/workflow-task.test.ts",
    "./script/efp/workflow/git-start.test.ts",
    "./script/efp/workflow/run-history.test.ts",
    "./script/efp/workflow/run-events.test.ts",
    "./script/efp/workflow/run-report.test.ts",
    "./script/efp/workflow/run-clarification.test.ts",
    "./script/efp/workflow/github-pr-service.test.ts",
    "./script/efp/workflow/github-pr-http.test.ts",
    "./script/efp/workflow/provider-text.test.ts",
    "./script/efp/workflow/provider-flow.test.ts",
    "./script/efp/workflow/code-execution-flow.test.ts",
    "./script/efp/workflow/code-batch-flow.test.ts",
    "./script/efp/workflow/code-connections.test.ts",
    "./script/efp/workflow/code-verification-flow.test.ts",
    "./script/efp/workflow/code-workspace.test.ts",
    "./script/efp/workflow/provider-observation.test.ts",
    "./script/efp/workflow/routing-policy.test.ts",
    "./script/efp/workflow/routing-http.test.ts",
    "./script/efp/workflow/research-flow.test.ts",
    "./script/efp/workflow/research-provider.test.ts",
    "./script/efp/workflow/desktop-trace-source.test.ts",
    "./script/efp/workflow/desktop-trace-flow.test.ts",
    "../app/efp-workflow/model/run-summary.test.ts",
    "../app/efp-workflow/ui/routing-preview-machine.test.ts",
    "../app/efp-workflow/ui/run-clarification-machine.test.ts",
    "../app/efp-workflow/ui/workflow-notices.test.ts",
    "../app/efp-workflow/ui/live-stages.test.ts",
    "../app/efp-workflow/model/mvp-roadmap.test.ts",
    "../app/efp-workflow/model/code-execution-client.test.ts",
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

/** Keep Web builds and the paired workspace independent of Desktop, Workflow and provider credentials. */
function runWeb(mode) {
  const child = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(?:path|pathext|systemroot|windir|comspec|systemdrive|tmp|temp|tmpdir|homedrive|homepath|userprofile|home|localappdata|xdg_data_home|lang|lc_all)$/i.test(key),
  ))
  const flags = ["--no-env-file", "--no-install"]
  const directory = "packages/core/script/efp/web/"
  if (mode === "web-sync" || mode === "web-rollback") {
    if (mode === "web-sync") {
      for (const [key, value] of Object.entries(env))
        if (/^(?:appdata|xdg_config_home|gh_config_dir|efp_workflow_port|gh_token)$/i.test(key)) child[key] = value
    }
    return runBun([...flags, directory + "sync.ts", mode === "web-sync" ? "sync" : "rollback", ...args], child)
  }
  if (mode === "web-migrate") {
    // Windows environment names become case-sensitive after copying process.env.
    const appData = Object.keys(env).find((key) => key.toUpperCase() === "APPDATA")
    if (appData && env[appData]) child.APPDATA = env[appData]
    return runBun([...flags, directory + "migrate.ts", ...args], child)
  }
  const credentials = Object.entries(env).flatMap(([name, value]) => {
    const key = process.platform === "win32" ? name.toUpperCase() : name
    return /^EFP_(GITHUB|GOOGLE)_(CLIENT_ID|CLIENT_SECRET|OWNER_ID)$/.test(key) ? [[key, value]] : []
  })
  if (mode === "web-oauth") {
    for (const [key] of credentials) child["EFP_" + key.split("_")[1] + "_OVERRIDE"] = "1"
    return runBun([...flags, "packages/cli/script/efp-oauth.mjs", ...args], child)
  }
  if (mode === "web") {
    for (const [name, value] of credentials) child[name] = value
    const [root, ...options] = args
    if (!root || root.startsWith("--")) {
      console.error("Expected a project directory, optionally followed by --port or --origin.")
      return 1
    }
    return runBun([...flags, directory + "server.ts", resolve(caller, root), ...options], child)
  }
  return runBun([...flags, directory + "build.ts", mode === "web-build" ? "build" : "activate", ...args], child)
}

/** Both CLIs address the same local Workflow. Only publication needs gh's config directories. */
function runWorkflowCli(mode) {
  const compose = mode === "workflow-pr" && args[1] === "--compose"
  const child = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(?:path|pathext|systemroot|windir|comspec|systemdrive|tmp|temp|tmpdir|homedrive|homepath|userprofile|home)$/i.test(key) ||
      (mode === "workflow-pr" && /^(?:appdata|localappdata|xdg_config_home|gh_config_dir)$/i.test(key)) ||
      (compose && /^(?:efp_workflow_project|docker_(?:config|host|context)|xdg_runtime_dir)$/i.test(key)),
  ))
  if (compose) return runBun(modes[mode], child)
  const local = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {}
  for (const key of ["EFP_WORKFLOW_REPO", "EFP_WORKFLOW_PORT", "EFP_WORKFLOW_WEB_ORIGIN"]) {
    const value = env[key] ?? local[key]
    if (value !== undefined) child[key] = value
  }
  return runBun(modes[mode], child)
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

/** Launches or checks the newest Desktop build using the saved Workflow release path. */
function runDesktopDemo() {
  const local = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {}
  const releasePath = (env.EFP_DESKTOP_DEMO_RELEASES ?? process.env.EFP_WORKFLOW_DESKTOP_RELEASES ?? local.EFP_WORKFLOW_DESKTOP_RELEASES)?.trim()
  if (!releasePath) {
    console.error("Set EFP_WORKFLOW_DESKTOP_RELEASES in .local/provider.env to the local Desktop release directory.")
    return 1
  }

  const check = args[0] === "--check"
  const version = check ? args[1] : args[0]
  if (args.length > (check ? 2 : 1)) {
    console.error("Usage: npm start -- [--check] [X.Y.Z]")
    return 1
  }
  const result = spawnSync(process.execPath, [
    "script/efp/desktop-demo.mjs",
    check ? "check" : "launch",
    ...(version === undefined ? [] : [version]),
  ], {
    cwd: repo,
    env: { ...env, EFP_DESKTOP_DEMO_RELEASES: releasePath },
    stdio: "inherit",
  })
  if (result.error) console.error("Could not start the Desktop demo launcher.")
  return result.status ?? 1
}

/** Packs Windows Desktop only after the matching CLI has been built from this checkout. */
function buildDesktop() {
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) {
    console.error("The EFP Desktop build requires native Windows x64 or arm64.")
    return 1
  }

  const desktopTarget = `windows-${process.arch}`
  const cliTarget = process.arch === "x64" ? "windows-x64-baseline" : desktopTarget
  const local = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {}
  const releasePath = (process.env.EFP_WORKFLOW_DESKTOP_RELEASES ?? local.EFP_WORKFLOW_DESKTOP_RELEASES)?.trim()
  const demo = (env.EFP_DESKTOP_DEMO_VERSION ?? local.EFP_DESKTOP_DEMO_VERSION)?.trim() || undefined
  if (releasePath && !demo) {
    console.error("Set EFP_DESKTOP_DEMO_VERSION to a new X.Y.Z before installing a local Workflow build.")
    return 1
  }
  if (demo !== undefined && !isDemoVersion(demo)) {
    console.error("EFP_DESKTOP_DEMO_VERSION must use X.Y.Z format.")
    return 1
  }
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

  const desktopEnv = {
    ...buildEnv,
    ...(demo ? { OPENCODE_VERSION: demo } : {}),
    OPENCODE_TARGET: desktopTarget,
    OPENCODE_EFP_DESKTOP: "1",
  }
  const desktopResult = runBun(["run", "--cwd", "packages/desktop", "build"], desktopEnv)
  if (desktopResult !== 0) return desktopResult
  const packResult = runBun(["run", "--cwd", "packages/desktop", "pack"], desktopEnv)
  if (packResult === 0 && demo)
    writeFileSync(
      resolve(repo, "dist/desktop/app", demoManifest),
      JSON.stringify({ version: demo, platform: process.platform, arch: process.arch }) + "\n",
    )
  if (packResult !== 0 || !releasePath) return packResult

  const verified = runBun(["script/efp/desktop-edit-smoke.mjs", "--packaged"], env)
  if (verified !== 0) return verified
  const install = spawnSync(process.execPath, ["script/efp/desktop-demo.mjs", "install"], {
    cwd: repo,
    env: { ...env, EFP_DESKTOP_DEMO_RELEASES: releasePath },
    stdio: "inherit",
  })
  if (install.error) console.error("Could not start the local Desktop release publisher.")
  return install.status ?? 1
}

const mode = process.argv[2]
if (mode === "desktop" || mode === "desktop-demo" || mode === "desktop-build") clearWorkflowEnvironment(env)
if (mode === "desktop") process.exitCode = runDesktop()
else if (mode === "desktop-demo") process.exitCode = runDesktopDemo()
else if (mode === "desktop-build") process.exitCode = buildDesktop()
else if (["web", "web-build", "web-activate", "web-oauth", "web-migrate", "web-sync", "web-rollback"].includes(mode))
  process.exitCode = runWeb(mode)
else if (mode === "workflow-task" || mode === "workflow-pr") process.exitCode = runWorkflowCli(mode)
else {
  const cmd = modes[mode]
  if (!Array.isArray(cmd)) throw new Error("Expected client, desktop, desktop-demo, desktop-build, server, workflow, workflow-task, workflow-pr, workflow-build or test")
  process.exitCode = runBun(cmd)
}
