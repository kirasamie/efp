import { Context, Data, Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { extractWebArtifact } from "./archive"
import { stageComposeClient } from "./compose-feed"
import { inspectWebBuild, installWebBuild, webChannel, WebSourceChanged } from "./release"

/** Immutable reference supplied by the release source. Digests cover the ZIP, not the extracted tree. */
export interface ReleaseArchive {
  readonly id: number
  readonly bytes: number
  readonly sha256: string
}

/** Only public commit identities and the local run reference may cross the admission boundary. */
export interface WebWorkflowProof {
  readonly runId: string
  readonly pull: number
  readonly head: string
  readonly merge: string
  readonly checkedAt: number
}

export interface WebCandidate {
  readonly revision: string
  readonly run: number
  readonly attempt: number
  readonly client: ReleaseArchive
  readonly report?: ReleaseArchive
  readonly workflow?: WebWorkflowProof
}

/** Report only a bounded reason. Provider output, redirect URLs and local paths never reach the terminal. */
export class DeliveryError extends Data.TaggedError("DeliveryError")<{
  readonly reason: "source" | "changed" | "archive" | "security" | "switch" | "storage" | "workflow" | "merge" | "lineage"
}> {}

/** A trusted source resolves the current release and reads only artifacts identified by that resolution. */
export class WebBuildSource extends Context.Service<WebBuildSource, {
  readonly latest: Effect.Effect<WebCandidate, DeliveryError>
  readonly download: (archive: ReleaseArchive) => Effect.Effect<Uint8Array, DeliveryError>
  /** Revalidate at the final filesystem boundary, without releasing the switch lock. */
  readonly current: (expected: WebCandidate) => Promise<boolean>
}>()("EFP/Web/BuildSource") {}

const SHA256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const count = Schema.Int.check(Schema.isGreaterThan(0))
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  revision: Schema.String,
  serialNumber: Schema.String.check(Schema.isPattern(/^urn:uuid:[a-f0-9-]{36}$/)),
  modified: Schema.Literal(false),
  status: Schema.Literal("passed"),
  counts: Schema.Struct({ high: Schema.Literal(0), critical: Schema.Literal(0) }),
  files: Schema.Array(Schema.Struct({ file: Schema.String, sha256: SHA256, entries: count })),
  components: count,
})))
const decodeBom = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  bomFormat: Schema.Literal("CycloneDX"),
  specVersion: Schema.Literal("1.6"),
  serialNumber: Schema.String,
  metadata: Schema.Struct({ component: Schema.Struct({ version: Schema.String }) }),
  components: Schema.Array(Schema.Struct({ "bom-ref": Schema.String })),
})))
const lockfiles = ["bun.lock", "sdks/vscode/bun.lock", ".github/release/cf/package-lock.json", ".github/release/wrangler/package-lock.json"]

/** Match the exact W22 inventory to the candidate. A preview or a prior release cannot lend its verdict. */
export async function verifyWebReport(directory: string, revision: string) {
  const json = async (name: string, limit: number) => {
    const file = join(directory, name)
    const stat = await lstat(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error("Invalid report")
    return readFile(file, "utf8")
  }
  const audit = decodeReport(await json("audit.json", 8_388_608))
  const bom = decodeBom(await json("sbom.cdx.json", 33_554_432))
  if (audit.revision !== revision || bom.metadata.component.version !== revision ||
      bom.serialNumber !== audit.serialNumber || bom.components.length !== audit.components ||
      new Set(bom.components.map(item => item["bom-ref"])).size !== audit.components ||
      audit.files.length !== lockfiles.length || lockfiles.some(name => !audit.files.some(item => item.file === name)))
    throw new Error("Mismatched dependency inventory")
}

const checked = <A>(reason: DeliveryError["reason"], task: () => Promise<A>) =>
  Effect.tryPromise({ try: task, catch: () => new DeliveryError({ reason }) })

/** A failed preview, download or admission leaves no unverified archive in the live release set. */
const extract = Effect.fnUntraced(function* (target: string, archive: ReleaseArchive) {
  const source = yield* WebBuildSource
  const blob = yield* source.download(archive)
  if (blob.byteLength !== archive.bytes || createHash("sha256").update(blob).digest("hex") !== archive.sha256)
    return yield* new DeliveryError({ reason: "archive" })
  yield* checked("archive", async () => {
    await mkdir(target, { mode: 0o700 })
    await extractWebArtifact(blob, target)
  })
  return blob
})

/** Verify in a private directory on the destination volume. Only an explicit apply may switch an active client. */
export const syncWeb = Effect.fn("Web.sync")(function* (apply?: string, compose = false) {
  const source = yield* WebBuildSource
  const candidate = yield* source.latest
  if (apply && apply !== "main" && apply !== candidate.revision) return yield* new DeliveryError({ reason: "changed" })
  if (apply && !candidate.report) return yield* new DeliveryError({ reason: "security" })
  let retainedScratch = false
  const outcome = yield* Effect.acquireUseRelease(
    checked("storage", async () => {
      await mkdir(webChannel, { recursive: true })
      return mkdtemp(join(webChannel, ".sync-"))
    }),
    Effect.fnUntraced(function* (scratch) {
      const client = join(scratch, "client")
      const reports = join(scratch, "reports")
      const bytes = yield* extract(client, candidate.client)
      const build = yield* checked("archive", () => inspectWebBuild(client, candidate.revision))
      if (candidate.report) {
        yield* extract(reports, candidate.report)
        yield* checked("security", () => verifyWebReport(reports, candidate.revision))
      }
      const result = {
        target: compose ? "compose" : "local",
        ...(candidate.workflow && { workflow: candidate.workflow }),
        revision: candidate.revision, run: candidate.run, files: Object.keys(build.files).length,
        security: candidate.report ? "passed" : "missing",
      }
      if (!apply) return { ...result, status: candidate.report ? "verified" : "blocked" }
      const confirm = () => source.current(candidate)
      const activated = yield* Effect.tryPromise({
        try: () => compose ? stageComposeClient({
          revision: candidate.revision, manifest: build.manifest,
          bytes: candidate.client.bytes, sha256: candidate.client.sha256,
        }, bytes, confirm) : installWebBuild(client, candidate.revision, build.manifest, confirm),
        catch: error => new DeliveryError({ reason: error instanceof WebSourceChanged ? "changed" : "switch" }),
      })
      return { ...result, status: compose ? "staged" : "active", ...activated }
    }),
    scratch => Effect.promise(() => rm(scratch, { recursive: true, force: true, maxRetries: 3 })
      .catch(() => { retainedScratch = true })),
  )
  return { ...outcome, ...(retainedScratch ? { retainedScratch: true as const } : {}) }
})
