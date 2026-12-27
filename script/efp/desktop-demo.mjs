import { spawn, spawnSync } from "node:child_process"
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

import { clearWorkflowEnvironment } from "../../packages/desktop/script/efp-environment.mjs"
import { demoInstallMarker, inspectDemoRelease, isDemoVersion, newestFirst, selectDemoRelease } from "../../packages/desktop/script/efp-demo-release.mjs"
export { demoManifest, isDemoVersion } from "../../packages/desktop/script/efp-demo-release.mjs"

/** Refuses remote shares and requires the operator to choose a trusted local release directory. */
async function releaseRoot() {
  const directory = process.env.EFP_DESKTOP_DEMO_RELEASES
  if (!directory || !isAbsolute(directory) || directory.startsWith("\\\\") || directory.startsWith("//"))
    throw new Error("Set EFP_DESKTOP_DEMO_RELEASES to an absolute, trusted local directory")
  await mkdir(directory, { recursive: true })
  const root = await realpath(directory)
  if (root.startsWith("\\\\") || root.startsWith("//")) throw new Error("The demo release directory must be local")
  return root
}

/** Copies into a staging directory and exposes the new version only after validation. */
async function publish(root, input) {
  const source = await realpath(resolve(input))
  const overlap = relative(source, root)
  if (!overlap || (!isAbsolute(overlap) && overlap !== ".." && !overlap.startsWith(".." + sep)))
    throw new Error("The release directory must be outside the build directory")
  const { version } = await inspectDemoRelease(source)
  const staging = await mkdtemp(join(root, ".staging-"))
  try {
    await cp(source, staging, {
      recursive: true,
      filter: async (entry) => {
        const stat = await lstat(entry)
        if (!stat.isDirectory() && !stat.isFile()) throw new Error("The demo package contains a non-regular file")
        return true
      },
    })
    if ((await inspectDemoRelease(staging)).version !== version) throw new Error("The build version changed during publication")
    await writeFile(join(staging, demoInstallMarker.file), demoInstallMarker.value, { flag: "wx" })
    await rename(staging, join(root, version))
    console.log(`Published EFP Desktop ${version}`)
  } catch (error) {
    const cleanup = await realpath(staging).catch(() => undefined)
    if (cleanup === staging && dirname(cleanup) === root) await rm(cleanup, { recursive: true, force: true })
    throw error
  }
}

const historyFile = ".efp-launches.json"

/** Only explicit, previously launched versions are eligible as the rollback preference. */
async function launches(root) {
  const file = join(root, historyFile)
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size > 256) return []
    const versions = JSON.parse(await readFile(file, "utf8"))
    return Array.isArray(versions) && versions.length <= 2 && versions.every(isDemoVersion) ? versions : []
  } catch {
    return []
  }
}

/** A check or failed spawn must never change the rollback target. */
async function rememberLaunch(root, version) {
  const prior = await launches(root)
  if (prior[0] === version) return
  const file = join(root, historyFile + "." + process.pid)
  await writeFile(file, JSON.stringify([version, ...prior].slice(0, 2)), { flag: "wx" })
  await rename(file, join(root, historyFile))
}

/** Keep the newest release and the last one actually launched. Never delete unmarked directories. */
async function prune(root) {
  const { version: latest } = await selectDemoRelease(root, undefined, () => {}, true)
  const result = spawnSync(join(process.env.SystemRoot ?? "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-Command",
    "Get-Process EFP,opencode-cli -ErrorAction SilentlyContinue | ForEach-Object { if ($_.Path) { $_.Path } else { 'unknown' } }; exit 0",
  ], { encoding: "utf8", windowsHide: true })
  const processes = result.stdout?.trim().split(/\r?\n/).filter(Boolean) ?? []
  if (result.status !== 0 || processes.some((file) => !isAbsolute(file))) {
    console.warn("Could not verify which Desktop releases are running. Previous releases were kept.")
    return
  }
  const older = (await readdir(root)).filter(isDemoVersion).sort(newestFirst)
  let rollback
  for (const version of await launches(root)) {
    if (version === latest || !older.includes(version)) continue
    const installed = await selectDemoRelease(root, version, () => {}, true).catch(() => undefined)
    if (installed) {
      rollback = version
      break
    }
  }
  for (const version of older) {
    if (newestFirst(version, latest) <= 0) continue
    const directory = join(root, version)
    const candidate = await selectDemoRelease(root, version, () => {}, true).catch(() => undefined)
    if (candidate?.version !== version || await realpath(directory).catch(() => undefined) !== directory) continue
    rollback ??= version
    if (version === rollback) continue
    if (processes.some((file) => resolve(file).toLowerCase().startsWith(directory.toLowerCase() + sep))) {
      console.warn(`Keeping EFP Desktop ${version} while it is running`)
      continue
    }

    // Taking the directory out of service first avoids damaging a release that Windows keeps open.
    const retired = join(root, ".retired-" + version)
    try {
      await rename(directory, retired)
      if (await realpath(retired) !== retired || dirname(retired) !== root) continue
      await rm(retired, { recursive: true, force: true })
      console.log(`Removed EFP Desktop ${version}`)
    } catch {
      console.warn(`Could not fully remove EFP Desktop ${version}`)
    }
  }
}

/** Runs the launcher only when called directly, including via npm. */
async function run(command, input) {
  if (process.platform !== "win32") throw new Error("EFP Desktop demo releases require Windows")
  if (!["publish", "install", "prune", "launch", "check"].includes(command)) throw new Error("Expected publish, install, prune, launch or check")
  const root = await releaseRoot()
  if (command === "prune") return prune(root)
  if (command === "publish" || command === "install") {
    await publish(root, input ?? fileURLToPath(new URL("../../dist/desktop/app", import.meta.url)))
    if (command === "install") await prune(root)
    return
  }
  const release = await selectDemoRelease(root, input)
  console.log(`EFP Desktop ${release.version}`)
  if (command === "check") return
  const env = { ...process.env, EFP_DESKTOP_DEMO_RELEASES: input === undefined ? root : "" }
  clearWorkflowEnvironment(env)
  const child = spawn(release.executable, [], { stdio: "inherit", windowsHide: true, env })
  await new Promise((done, reject) => {
    child.once("spawn", () => {
      void rememberLaunch(root, release.version).catch(() => console.warn("Could not save Desktop launch history."))
    })
    child.once("error", reject)
    child.once("exit", (code) => {
      process.exitCode = code ?? 1
      done()
    })
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv[2], process.argv[3]).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
