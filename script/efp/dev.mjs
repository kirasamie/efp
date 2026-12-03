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
    "../app/efp-workflow/ui/routing-preview-machine.test.ts",
    "../app/efp-workflow/ui/run-clarification-machine.test.ts",
    "../app/efp-workflow/model/mvp-roadmap.test.ts",
    ...args,
  ],
}
const cmd = modes[process.argv[2]]
if (!cmd) throw new Error("Expected client, server, workflow, workflow-build or test")
const result = spawnSync(localBun ?? "bun", cmd, { cwd: repo, env, stdio: "inherit" })
if (result.error?.code === "ENOENT")
  console.error("Bun not found. Install the native Bun executable and add it to PATH.")
else if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
