import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import semver from "semver"

const root = await realpath(fileURLToPath(new URL("../../", import.meta.url)))
const locks = [
  "bun.lock",
  "sdks/vscode/bun.lock",
  ".github/release/cf/package-lock.json",
  ".github/release/wrangler/package-lock.json",
]
const severity = ["critical", "high", "moderate", "low", "info"]
const registry = "https://registry.npmjs.org/"
const inventory = new Map()
const patches = []
const query = new Map()
const records = []

function git(...args) {
  return execFileSync(
    "git",
    [
      "--no-optional-locks",
      "-c",
      "safe.directory=" + root.replaceAll("\\", "/"),
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    { cwd: root, encoding: "utf8" },
  ).trim()
}

/** Include resolved public packages only. Never send workspace names, repository URLs or integrity values to npm. */
function record(name, version, file, integrity) {
  if (!/^(?:@[a-z\d._~-]+\/)?[a-z\d._~-]+$/i.test(name) || !semver.valid(version))
    throw new Error("Invalid npm identity in " + file)
  const match = /^sha(1|256|384|512)-([a-zA-Z0-9+/]+=*)$/.exec(integrity)
  if (!match) throw new Error("Missing package integrity in " + file)
  const content = Buffer.from(match[2], "base64").toString("hex")
  if (content.length !== (match[1] === "1" ? 40 : Number(match[1]) / 4))
    throw new Error("Invalid package hash in " + file)
  const group = name.includes("/") ? name.split("/")[0] : undefined
  const purl = "pkg:npm/" + name.replace("@", "%40") + "@" + encodeURIComponent(version)
  const component = inventory.get(purl) ?? {
    type: "library",
    "bom-ref": purl,
    group,
    name: name.split("/").at(-1),
    version,
    purl,
    hashes: [{ alg: "SHA-" + match[1], content }],
    properties: [],
  }
  if (component.hashes[0].content !== content) throw new Error("Conflicting integrity for " + name)
  if (!component.properties.some((entry) => entry.value === file))
    component.properties.push({ name: "efp:lockfile", value: file })
  inventory.set(purl, component)
  if (!query.has(name)) query.set(name, new Set())
  query.get(name).add(version)
  records.push({ name, version, file })
  return component
}

/** Bun's workspace links are local. Record pinned Git sources separately and never treat them as npm releases. */
function bunEntry(row, file) {
  const identity = row[0]
  const index = identity.lastIndexOf("@")
  if (index < 1) throw new Error("Invalid Bun dependency")
  const name = identity.slice(0, index)
  const version = identity.slice(index + 1)
  if (version.startsWith("workspace:")) return
  const github = /^github:([\w.-]+\/[\w.-]+)#([0-9a-f]{7,40})$/.exec(version)
  if (github) {
    const purl = "pkg:github/" + github[1] + "@" + github[2]
    inventory.set(purl, {
      type: "library",
      "bom-ref": purl,
      name,
      version: github[2],
      purl,
      properties: [
        { name: "efp:lockfile", value: file },
        { name: "efp:audit", value: "non-npm" },
      ],
    })
    return
  }
  if (row[1] !== "") throw new Error("Unexpected registry in " + file)
  return record(name, version, file, row[3])
}

/** Retain the immutable registry digest and separately identify the exact local patch used by this lock. */
async function patched(component, name, file) {
  if (!/^patches\/[a-zA-Z0-9._@%+-]+\.patch$/.test(file)) throw new Error("Unexpected patch location")
  const path = resolve(root, file)
  if ((await realpath(path)) !== path) throw new Error("Unexpected patch link")
  const sha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex")
  component.properties.push({ name: "efp:patch", value: file }, { name: "efp:patch:sha256", value: sha256 })
  patches.push({ package: name, file, sha256 })
}

/** Fail closed if a file is absent or a package cannot be classified. */
async function inventoryFile(file) {
  const bytes = await readFile(resolve(root, file))
  const lock = Bun.JSONC.parse(bytes.toString("utf8"))
  const bun = file.endsWith("bun.lock")
  if (!(bun ? [1, 3] : [3]).includes(lock.lockfileVersion)) throw new Error("Unsupported lockfile version for " + file)
  const start = records.length
  for (const [path, row] of Object.entries(lock.packages)) {
    if (bun) {
      const component = bunEntry(row, file)
      const patch = lock.patchedDependencies?.[row[0]]
      if (component && patch && !patches.some((entry) => entry.package === row[0] && entry.file === patch))
        await patched(component, row[0], patch)
    } else if (path) {
      if (!path.includes("node_modules/") || !row.resolved?.startsWith(registry))
        throw new Error("Unexpected package source in " + file)
      record(row.name ?? path.split("node_modules/").at(-1), row.version, file, row.integrity)
    }
  }
  if (records.length === start) throw new Error("No package versions in " + file)
  return { file, sha256: createHash("sha256").update(bytes).digest("hex"), entries: records.length - start }
}

/** Only an advisory ID matching a version in this exact input counts. Repeated lock rows are counted once. */
async function advisories() {
  const response = await fetch(registry + "-/npm/v1/security/advisories/bulk", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify(Object.fromEntries(Array.from(query, ([name, versions]) => [name, [...versions]]))),
  })
  if (!response.ok) throw new Error("npm advisory lookup failed with HTTP " + response.status)
  const data = await response.json()
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid npm advisory response")
  const findings = new Map()
  for (const [name, rows] of Object.entries(data)) {
    if (!query.has(name) || !Array.isArray(rows)) throw new Error("Unexpected npm advisory group")
    for (const row of rows) {
      const range = row.vulnerable_versions
      if (
        (row.name !== undefined && row.name !== name) ||
        !severity.includes(row.severity) ||
        !Number.isSafeInteger(row.id) ||
        typeof range !== "string" ||
        !semver.validRange(range)
      )
        throw new Error("Malformed npm advisory for " + name)
      const id = /^https:\/\/github\.com\/advisories\/(GHSA-[\w-]+)$/.exec(row.url)?.[1] ?? "npm-" + row.id
      const affected = records.filter(
        (entry) => entry.name === name && semver.satisfies(entry.version, range, { includePrerelease: true }),
      )
      if (!affected.length) continue
      const finding = findings.get(id) ?? { id, severity: row.severity, affected: [] }
      if (severity.indexOf(row.severity) < severity.indexOf(finding.severity)) finding.severity = row.severity
      for (const item of affected) {
        if (
          !finding.affected.some(
            (prev) => prev.file === item.file && prev.name === name && prev.version === item.version,
          )
        )
          finding.affected.push(item)
      }
      findings.set(id, finding)
    }
  }
  return [...findings.values()].sort((a, b) => a.id.localeCompare(b.id))
}

async function audit() {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length && args[0] !== "--preview")) throw new Error("Expected an optional --preview")
  const strict = !args.length || process.env.GITHUB_BASE_REF === "main" || process.env.GITHUB_REF === "refs/heads/main"
  const revision = git("rev-parse", "HEAD")
  const modified = Boolean(
    git(
      "status",
      "--porcelain",
      "--",
      ...locks,
      "patches",
      "package.json",
      "sdks/vscode/package.json",
      ".github/release/cf/package.json",
      ".github/release/wrangler/package.json",
      "script/efp/dependencies.mjs",
    ),
  )
  if (process.env.GITHUB_ACTIONS && (revision !== process.env.GITHUB_SHA || modified))
    throw new Error("Revision mismatch")
  const directory = resolve(root, "dist/efp-security")
  for (const path of [resolve(root, "dist"), directory]) {
    await mkdir(path, { recursive: true })
    if ((await realpath(path)) !== path) throw new Error("Security reports cannot be written through links.")
  }
  const timestamp = new Date().toISOString()
  const serialNumber = "urn:uuid:" + randomUUID()
  const save = async (file, value) => {
    const pending = resolve(directory, randomUUID() + ".tmp")
    await writeFile(pending, JSON.stringify(value, null, 2) + "\n", { flag: "wx" })
    await rename(pending, resolve(directory, file))
  }
  await save("audit.json", { revision, modified, timestamp, serialNumber, status: "incomplete" })
  const files = []
  for (const file of locks) files.push(await inventoryFile(file))
  await save("sbom.cdx.json", {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber,
    version: 1,
    metadata: {
      timestamp,
      component: { type: "application", name: "EFP", version: revision + (modified ? "-modified" : "") },
      properties: files.map(({ file, sha256 }) => ({ name: "efp:sha256:" + file, value: sha256 })),
    },
    components: [...inventory.values()].sort((a, b) => a.purl.localeCompare(b.purl)),
  })
  const info = { timestamp, revision, modified, serialNumber, files, patches, components: inventory.size }
  const findings = await advisories()
  const counts = Object.fromEntries(
    severity.map((level) => [level, findings.filter((row) => row.severity === level).length]),
  )
  const blocked = counts.critical > 0 || counts.high > 0
  await save("audit.json", { ...info, status: blocked ? "blocked" : "passed", counts, findings })
  console.log("EFP npm dependencies", revision, { modified, components: inventory.size, ...counts })
  if (blocked) {
    console.error("EFP release blocked. See dist/efp-security/audit.json for the affected packages.")
    if (strict || counts.critical) process.exitCode = 1
  }
}
await audit()
