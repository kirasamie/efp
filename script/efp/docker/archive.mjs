import { execFileSync } from "node:child_process"
import { randomBytes, subtle } from "node:crypto"
import { lstat, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

const limit = 4 * 1024 * 1024
const version = "efp-compose-v1"
const options = { flag: "wx", mode: 0o600 }

/** Only explicit operator messages may be printed by the CLI. System errors often contain private paths. */
export class SnapshotError extends Error {}

/** Apply a private DACL at creation and hold the exclusive handle until the key is durable. */
function writeWindowsKey(path, bytes) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$acl = [Security.AccessControl.FileSecurity]::new()",
    "$acl.SetAccessRuleProtection($true, $false)",
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))",
    "$out = [IO.FileStream]::new($env:EFP_NEW_KEY, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl)",
    "try {",
    "$check = $out.GetAccessControl()",
    "$rules = $check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])",
    "if (!$check.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value) { exit 1 }",
    "$reader = [IO.BinaryReader]::new([Console]::OpenStandardInput())",
    "$key = $reader.ReadBytes(32)",
    "if ($key.Length -ne 32) { exit 1 }",
    "$out.Write($key, 0, 32)",
    "$out.Flush($true)",
    "} finally { $out.Dispose() }",
  ].join("\n")
  const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe")
  try {
    execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", command], {
      windowsHide: true,
      input: bytes,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 15000,
      env: { ...process.env, EFP_NEW_KEY: path },
    })
  } catch {
    throw new SnapshotError("Cannot secure the new key file. Select a private local NTFS directory.")
  }
}

/** A new local key protects exactly one snapshot. Never accept it on the command line or in an environment variable. */
export async function makeKey(path) {
  const bytes = randomBytes(32)
  if (process.platform === "win32") writeWindowsKey(path, bytes)
  else await writeFile(path, bytes, { ...options, flush: true })
  return subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt"])
}

/** Reject links, devices and unexpected file sizes before loading any untrusted archive part. */
async function read(path, min, max) {
  const info = await lstat(path)
  if (!info.isFile() || info.size < min || info.size > max) throw new SnapshotError("Invalid EFP snapshot file.")
  return readFile(path)
}

/** Authenticate each bounded part independently before any bytes reach the extractor. */
async function seal(folder, key, name, data) {
  const iv = randomBytes(12)
  const additionalData = Buffer.from(version + ":" + name)
  const bytes = await subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, data)
  await writeFile(join(folder, name), Buffer.concat([iv, Buffer.from(bytes)]), options)
}

async function open(folder, key, name, max) {
  const bytes = await read(join(folder, name), 29, max + 28)
  const iv = bytes.subarray(0, 12)
  const additionalData = Buffer.from(version + ":" + name)
  return Buffer.from(await subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, bytes.subarray(12)))
}

/** Keep memory bounded even for large repositories. A manifest is written only after all tar processes exit. */
export async function pack(folder, key, volume, stream) {
  const part = Buffer.allocUnsafe(limit)
  let size = 0
  let count = 0
  for await (const chunk of stream) {
    for (let offset = 0; offset < chunk.length; ) {
      const length = Math.min(chunk.length - offset, limit - size)
      chunk.copy(part, size, offset, offset + length)
      size += length
      offset += length
      if (size === limit) {
        await seal(folder, key, volume + "." + count++, part)
        size = 0
      }
    }
  }
  if (size) await seal(folder, key, volume + "." + count++, part.subarray(0, size))
  if (!count) throw new SnapshotError("Empty Docker archive stream.")
  return count
}

/** The authenticated manifest binds the image revision and the complete ordered part counts. */
export function finish(folder, key, revision, parts, bindings) {
  return seal(folder, key, "manifest", Buffer.from(JSON.stringify({ version, revision, parts, bindings })))
}

/** Refuse corrupt or incomplete snapshots before allocating new volumes. Authenticate again while restoring. */
export async function verify(folder, keyPath, volumes, bindings, confirmLegacy = false) {
  const key = await subtle.importKey("raw", await read(keyPath, 32, 32), "AES-GCM", false, ["decrypt"])
  const manifest = JSON.parse((await open(folder, key, "manifest", 4096)).toString())
  if (
    manifest.version !== version ||
    typeof manifest.revision !== "string" ||
    !/^[0-9a-f]{40}$/.test(manifest.revision)
  )
    throw new SnapshotError("Unsupported EFP snapshot.")
  if (
    (bindings
      ? !manifest.bindings || Object.keys(manifest.bindings).length !== Object.keys(bindings).length
      : manifest.bindings !== undefined) ||
    !manifest.parts ||
    Object.keys(manifest.parts).length !== volumes.length ||
    volumes.some((volume) => !Object.hasOwn(manifest.parts, volume))
  )
    throw new SnapshotError("EFP snapshot does not match the requested volume set or original project paths.")
  if (bindings) {
    for (const [service, expected] of Object.entries(bindings)) {
      const actual = manifest.bindings[service]
      if (actual === null) {
        if (!confirmLegacy)
          throw new SnapshotError(
            "Unconfirmed legacy workspace. Verify both original folders before using restore-data with --confirm-legacy.",
          )
      } else if (actual !== expected) {
        throw new SnapshotError("EFP snapshot does not match the requested volume set or original project paths.")
      }
    }
  }
  async function* unpack(volume) {
    const count = manifest.parts?.[volume]
    if (!Number.isSafeInteger(count) || count < 1) throw new SnapshotError("Missing volume in the EFP snapshot.")
    for (let i = 0; i < count; i++) yield await open(folder, key, volume + "." + i, limit)
  }
  for (const volume of volumes) {
    for await (const chunk of unpack(volume)) {
      if (!chunk.length) throw new SnapshotError("Empty part in EFP snapshot.")
    }
  }
  return { revision: manifest.revision, unpack }
}
