import { resolve } from "node:path"

const npmPackage =
  /^(?<name>(?:@[^/@\s]+\/)?[^/@\s]+)@(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/

const reportPath = process.argv[2]
const revision = process.env.GITHUB_SHA
if (!reportPath || !revision || !/^[a-f0-9]{40}$/.test(revision)) {
  throw new Error("Provide the CycloneDX path and a full GITHUB_SHA")
}

const inventory = await Bun.file(reportPath).json()
if (
  inventory.bomFormat !== "CycloneDX" ||
  inventory.metadata?.component?.version !== revision ||
  !Array.isArray(inventory.components)
) {
  throw new Error("Expected a CycloneDX inventory for the current revision")
}

const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", "bun.lock", ":(glob)**/bun.lock"])
if (listed.exitCode !== 0) throw new Error("Unable to list tracked Bun lockfiles")
const lockfiles = listed.stdout.toString().split("\0").filter(Boolean)
if (!lockfiles.includes("bun.lock")) throw new Error("The project Bun lockfile is missing")

const observed = new Set(
  inventory.components
    .filter((component) => component.purl?.startsWith("pkg:npm/"))
    .map((component) => decodeURIComponent(component.purl.slice("pkg:npm/".length)).split("?")[0]),
)
const expected = new Set()
for (const path of lockfiles) {
  const lock = Bun.JSONC.parse(await Bun.file(resolve(path)).text())
  if (!lock.packages || Array.isArray(lock.packages)) throw new Error("Unknown Bun lockfile format")
  for (const entry of Object.values(lock.packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") throw new Error("Invalid Bun lockfile entry")
    if (npmPackage.test(entry[0])) expected.add(entry[0])
  }
}

const missing = [...expected].filter((dependency) => !observed.has(dependency))
if (expected.size === 0 || missing.length) {
  throw new Error(
    "SBOM misses " +
      missing.length +
      " of " +
      expected.size +
      " resolved npm components: " +
      missing.slice(0, 8).join(", "),
  )
}
console.log(
  "SBOM includes " + expected.size + " resolved npm components across " + lockfiles.length + " Bun lockfiles.",
)
