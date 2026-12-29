import { execFileSync } from "node:child_process"
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"

// Only committed sources enter the build. Never send a developer's checkout, .git, or provider profiles.
const root = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)))
const git = (...args) =>
  execFileSync(
    "git",
    [
      "--no-optional-locks",
      "-c",
      "safe.directory=" + root.replaceAll("\\", "/"),
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    { cwd: root, encoding: "utf8" },
  ).trim()

const inputs = ["package.json", "bun.lock", "bunfig.toml", "patches", "packages", "services", "script", "compose.yaml", "compose.projects.yaml", "compose.web-updates.yaml", "compose.web-https.yaml"]
const revision = git("rev-parse", "--verify", "HEAD")
if (!/^[0-9a-f]{40}$/.test(revision) || git("status", "--porcelain", "--untracked-files=normal", "--", ...inputs))
  throw new Error("Commit changes to EFP build inputs before preparing the Compose snapshot.")

const context = resolve(root, "dist/efp-compose")
for (const path of [resolve(root, "dist"), context, resolve(root, "dist/efp-web-compose")]) {
  mkdirSync(path, { recursive: true })
  if (realpathSync(path) !== path) throw new Error("Expected a local build directory without links.")
}
const temp = resolve(context, randomUUID() + ".tar")
try {
  git("archive", "--format=tar", "--output=" + temp, revision, "--", ...inputs)
  writeFileSync(resolve(context, ".dockerignore"), "*\n!source.tar\n")
  renameSync(temp, resolve(context, "source.tar"))
  console.log("Prepared EFP Compose", revision)
} finally {
  rmSync(temp, { force: true })
}
