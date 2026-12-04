import { lstat, readFile, readdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative } from "node:path"

export const demoManifest = "efp-desktop-demo.json"
export const demoInstallMarker = { file: "efp-desktop-demo-installed", value: "efp-local-demo-v1\n" }
const executable = "EFP.exe"
const requiredFiles = [executable, join("resources", "app.asar"), join("resources", "opencode-cli.exe")]

/** Accepts an ordered release version with bounded numeric parts.
 * @param {unknown} version
 * @returns {version is string}
 */
export function isDemoVersion(version) {
  return typeof version === "string" && /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(version)
}

/** Orders release numbers numerically, greatest first.
 * @param {string} left
 * @param {string} right
 */
export function newestFirst(left, right) {
  const a = left.split(".").map(Number)
  const b = right.split(".").map(Number)
  return b[0] - a[0] || b[1] - a[1] || b[2] - a[2]
}

/** Checks a complete package for this machine without opening the executable.
 * @param {string} directory
 */
export async function inspectDemoRelease(directory) {
  if (!(await lstat(directory)).isDirectory() || !(await lstat(join(directory, "resources"))).isDirectory())
    throw new Error("The demo package must use regular directories")
  const manifestPath = join(directory, demoManifest)
  const manifestFile = await lstat(manifestPath)
  if (!manifestFile.isFile() || manifestFile.size > 4096) throw new Error("Invalid demo manifest file")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  if (!isDemoVersion(manifest?.version) || manifest.platform !== process.platform || manifest.arch !== process.arch)
    throw new Error("The demo package has an invalid version or targets a different machine")
  for (const file of requiredFiles) {
    const stat = await lstat(join(directory, file))
    if (!stat.isFile() || stat.size === 0) throw new Error(`Invalid demo package file: ${file}`)
  }
  return { version: manifest.version, executable: join(directory, executable) }
}

/** Selects the newest complete release, or resolves an explicit rollback version.
 * @param {string} root
 * @param {string | undefined} requested
 * @param {(message: string) => void} warn
 * @param {boolean} installedOnly
 */
export async function selectDemoRelease(root, requested, warn = console.warn, installedOnly = false) {
  if (requested !== undefined && !isDemoVersion(requested)) throw new Error("Expected a version in X.Y.Z format")
  const versions = requested ? [requested] : (await readdir(root)).filter(isDemoVersion).sort(newestFirst)
  for (const version of versions) {
    try {
      const release = await inspectDemoRelease(join(root, version))
      if (release.version !== version) throw new Error("The package version does not match the release directory")
      if (installedOnly && !await hasInstallMarker(release.executable)) continue
      return release
    } catch (error) {
      if (requested) throw error
      warn(`Skipping invalid EFP Desktop release ${version}`)
    }
  }
  throw new Error("No valid EFP Desktop demo release is available")
}

/** Identifies packages added by the local publisher. @param {string} executable */
async function hasInstallMarker(executable) {
  const marker = join(dirname(executable), demoInstallMarker.file)
  const stat = await lstat(marker).catch(() => undefined)
  return stat?.isFile() && stat.size === Buffer.byteLength(demoInstallMarker.value) &&
    await readFile(marker, "utf8") === demoInstallMarker.value
}

/** Finds a newer complete package only for a client running from the trusted demo directory.
 * @param {string | undefined} directory Uses the installed package location when omitted. An empty value disables updates.
 * @param {string} currentVersion
 * @param {string} currentExecutable
 */
export async function latestDemoUpdate(directory, currentVersion, currentExecutable) {
  const inferDirectory = directory === undefined
  if (inferDirectory) {
    const installed = dirname(currentExecutable)
    if (basename(installed) !== currentVersion) return
    directory = dirname(installed)
  }
  if (!directory) return
  if (!isAbsolute(directory) || directory.startsWith("\\\\") || directory.startsWith("//") || !isDemoVersion(currentVersion))
    return
  const root = await realpath(directory)
  if (root.startsWith("\\\\") || root.startsWith("//")) return
  const current = await selectDemoRelease(root, currentVersion)
  if (relative(current.executable, currentExecutable)) return
  if (inferDirectory && !await hasInstallMarker(current.executable)) return
  const latest = await selectDemoRelease(root, undefined, () => {}, inferDirectory)
  if (newestFirst(latest.version, current.version) < 0) return latest
}
