import { Schema } from "effect"
import { isDemoVersion, newestFirst } from "../../../script/efp-demo-release.mjs"

/** Channel URLs are build inputs. Credentials, query strings and path aliases never enter the application. */
export function archiveChannel(raw: string | undefined) {
  if (!raw) return ""
  if (!/^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/(?:[a-zA-Z0-9_-]+\/)*$/.test(raw) || new URL(raw).href !== raw)
    throw new Error("Expected a canonical HTTPS directory for EFP_DESKTOP_ARCHIVE_CHANNEL")
  return raw
}

/** Only this exact package name can be fetched relative to the build's trusted channel. */
const Manifest = Schema.fromJsonString(Schema.Struct({
  version: Schema.String.check(Schema.isMaxLength(26)),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  platform: Schema.Literal("win32"),
  arch: Schema.Literals(["x64", "arm64"]),
  archive: Schema.String.check(Schema.isMaxLength(128)),
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
}))

export type ArchiveRelease = typeof Manifest.Type

const decode = Schema.decodeUnknownSync(Manifest, { onExcessProperty: "error" })

/** Treat invalid metadata as unavailable, including stale or cross-architecture releases. */
export function newerArchive(json: string, version: string, arch: string) {
  const release = decode(json)
  const current = version.split("-")[0]
  if (!isDemoVersion(current) || !isDemoVersion(release.version) || release.arch !== arch) return
  if (newestFirst(release.version, current) >= 0) return
  if (release.archive !== `EFP-${release.version}-win-${release.arch}-${release.revision}.zip`) return
  return release
}
