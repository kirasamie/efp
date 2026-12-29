import { execFileSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { activateRelease, stageRelease } from "../../../packages/core/script/efp/web/release"

// The Docker image contains a single immutable Web release built from the archived commit.
const revision = (await readFile(".revision", "utf8")).trim()
if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Missing Git archive revision")
const stage = resolve("dist/efp-web/.staging")
execFileSync("node", ["node_modules/vite/bin/vite.js", "build", "--mode", "efp-web", "--outDir", stage], {
  cwd: "packages/app",
  stdio: "inherit",
  env: { ...process.env, EFP_WEB_REVISION: revision, OPENCODE_CHANNEL: "prod" },
})
await stageRelease(stage, revision)
await activateRelease(revision)
