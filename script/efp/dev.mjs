import { existsSync } from "node:fs"
import { delimiter, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const repo = fileURLToPath(new URL("../../", import.meta.url))
const workspace = resolve(repo, "..")
const localBin = resolve(workspace, ".tools/node_modules/bun/bin")
const localBun = resolve(localBin, process.platform === "win32" ? "bun.exe" : "bun")
const bun = existsSync(localBun) ? localBun : "bun"
const env = { ...process.env, PATH: localBin + delimiter + process.env.PATH }
const envFile = resolve(workspace, ".local/provider.env")
const args = process.argv.slice(3)
const modes = {
  client: [...(existsSync(envFile) ? ["--env-file=" + envFile] : []), "script/efp/launch.ts", ...args.map(p => resolve(p))],
  server: ["packages/core/script/efp/workflow-server.ts", ...args],
  test: ["test", "./script/efp/launch.test.ts", "./packages/core/script/efp/regression.test.ts", "./packages/core/script/efp/workflow-server.test.ts"],
}
const cmd = modes[process.argv[2]]
if (!cmd) throw new Error("Expected client, server or test")
const result = spawnSync(bun, cmd, { cwd: repo, env, stdio: "inherit" })
if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
