import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { demoManifest } from "./desktop-demo.mjs"
import { latestDemoUpdate } from "../../packages/desktop/script/efp-demo-release.mjs"

const script = fileURLToPath(new URL("./desktop-demo.mjs", import.meta.url))

/** Publishes a portable fixture whose executable can be opened by the Windows launcher. */
async function fixture(root, version) {
  const build = join(root, "build-" + version)
  await mkdir(join(build, "resources"), { recursive: true })
  await copyFile(join(process.env.SystemRoot, "System32", "cmd.exe"), join(build, "EFP.exe"))
  await writeFile(join(build, "resources", "app.asar"), version)
  await writeFile(join(build, "resources", "opencode-cli.exe"), "fixture cli")
  await writeFile(join(build, demoManifest), JSON.stringify({ version, platform: process.platform, arch: process.arch }))
  return build
}

test("publishes complete immutable releases and launches the highest valid release", { skip: process.platform !== "win32" }, async () => {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, "efp-demo-test-"))
  const releases = join(root, "releases")
  const invoke = (...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 5000,
    input: "echo DEMO_LAUNCH_OK\r\nif defined EFP_DESKTOP_DEMO_RELEASES echo WATCH_ENABLED\r\nexit 0\r\n",
    env: { ...process.env, EFP_DESKTOP_DEMO_RELEASES: releases },
  })

  try {
    const old = await fixture(root, "2.9.0")
    const next = await fixture(root, "2.10.0")
    assert.equal(invoke("publish", old).status, 0)
    assert.match(invoke("check").stdout, /2\.9\.0/)
    assert.equal(invoke("publish", next).status, 0)
    await mkdir(join(releases, "3.0.0"))

    const active = invoke("launch")
    assert.equal(active.status, 0, active.stderr)
    assert.match(active.stdout, /2\.10\.0/)
    assert.match(active.stdout, /DEMO_LAUNCH_OK/)
    assert.match(active.stdout, /(?<=\r?\n)WATCH_ENABLED\r?\n/)
    assert.doesNotMatch(invoke("launch", "2.9.0").stdout, /(?<=\r?\n)WATCH_ENABLED\r?\n/)
    assert.match(invoke("check", "2.9.0").stdout, /2\.9\.0/)
    assert.equal(invoke("check", "3.0.0").status, 1)

    const installedOld = join(releases, "2.9.0", "EFP.exe")
    const installedCurrent = join(releases, "2.10.0", "EFP.exe")
    assert.deepEqual(await latestDemoUpdate(releases, "2.9.0", installedOld), {
      version: "2.10.0",
      executable: installedCurrent,
    })
    assert.equal(await latestDemoUpdate(undefined, "2.9.0", join(old, "EFP.exe")), undefined)
    assert.equal(await latestDemoUpdate(releases, "2.10.0", installedCurrent), undefined)
    assert.equal(await latestDemoUpdate(releases, "2.9.0", join(old, "EFP.exe")), undefined)
    assert.equal(await latestDemoUpdate("\\\\server\\share", "2.9.0", installedOld), undefined)

    await writeFile(join(next, "resources", "app.asar"), "replacement")
    assert.equal(invoke("publish", next).status, 1)
    assert.equal(await readFile(join(releases, "2.10.0", "resources", "app.asar"), "utf8"), "2.10.0")
    assert.deepEqual((await readdir(releases)).sort(), ["2.10.0", "2.9.0", "3.0.0"])
    const unpublished = await fixture(root, "3.1.0")
    await cp(unpublished, join(releases, "3.1.0"), { recursive: true })
    assert.deepEqual(await latestDemoUpdate(undefined, "2.9.0", installedOld), {
      version: "2.10.0",
      executable: installedCurrent,
    })
    assert.equal(await latestDemoUpdate(undefined, "2.10.0", installedCurrent), undefined)
    const oldest = await fixture(root, "2.8.0")
    assert.equal(invoke("publish", oldest).status, 0)
    const cleanupRun = invoke("prune")
    assert.equal(cleanupRun.status, 0, cleanupRun.stderr)
    assert.match(cleanupRun.stdout, /Removed EFP Desktop 2\.8\.0/)
    assert.deepEqual((await readdir(releases)).sort(), ["2.10.0", "2.9.0", "3.0.0", "3.1.0"])
  } finally {
    const cleanup = await realpath(root)
    if (cleanup === root && dirname(cleanup) === temp) await rm(cleanup, { recursive: true, force: true })
  }
})
