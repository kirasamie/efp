import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { activateRelease, releasePath, stageRelease, webChannel } from "./release"

const root = resolve(import.meta.dir, "../../../../..")
const app = resolve(root, "packages/app")
// Trust only the checkout containing this launcher, including shared Windows workspaces.
const git = (...args: string[]) =>
  execFileSync("git", [
    "--no-optional-locks", "-c", "safe.directory=" + root.replaceAll("\\", "/"),
    "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", ...args,
  ], { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim()

function cleanHead() {
  const sha = git("rev-parse", "HEAD")
  if (
    git("status", "--porcelain", "--untracked-files=normal", "--", "packages", "script/efp", "bun.lock", "package.json")
  )
    throw new Error("Commit the working changes before building a versioned Web client.")
  return sha
}

async function build(stageOnly: boolean) {
  const revision = cleanHead()
  if (!existsSync(releasePath(revision))) {
    await mkdir(webChannel, { recursive: true })
    const stage = await mkdtemp(join(webChannel, ".build-"))
    try {
      const vite = join(app, "node_modules/vite/bin/vite.js")
      const child = Bun.spawn(["node", vite, "build", "--mode", "efp-web", "--outDir", stage], {
        cwd: app,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        env: { ...process.env, EFP_WEB_REVISION: revision, OPENCODE_CHANNEL: "prod" },
      })
      if ((await child.exited) !== 0 || cleanHead() !== revision)
        throw new Error("Web build failed or checkout changed.")
      await stageRelease(stage, revision)
    } finally {
      if (existsSync(stage)) await rm(stage, { recursive: true, force: true })
    }
  }
  if (!stageOnly && (await activateRelease(revision)).retainedLock) console.warn("EFP Web switched but .switch requires cleanup")
  console.info("EFP Web", stageOnly ? "staged" : "active", revision)
}

const [command, arg, ...extra] = process.argv.slice(2)
if (command === "build" && (arg === undefined || arg === "--stage") && !extra.length) await build(!!arg)
else if (command === "activate" && arg && !extra.length) {
  if ((await activateRelease(arg)).retainedLock) console.warn("EFP Web switched but .switch requires cleanup")
  console.info("EFP Web active", arg)
} else throw new Error("Expected build [--stage] or activate <commit SHA>.")
