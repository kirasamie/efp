import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { EfpDesktopEffort } from "@opencode/schema/efp-desktop-runtime"
import { Option, Schema } from "effect"
import type { MediaInput, VideoReceipt } from "./media"
import { withProviderTransaction } from "./budget-ledger"

export type VideoRecovery = ReturnType<typeof videoRecovery>
export type VideoSettlement = (usd: number, record?: (db: DatabaseSync) => void) => void
type Database = <A>(use: (db: DatabaseSync) => A) => A | null
type Vault = {
  readonly seal: (text: string) => Promise<Uint8Array>
  readonly open: (bytes: Uint8Array) => Promise<string>
}

const lifetime = 24 * 60 * 60 * 1000
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const sealed = Schema.Struct({
  kind: Schema.Literal("efp-venice-retrieve-v1"),
  scope: hash,
  job: hash,
  revision: Schema.String.check(Schema.isBetweenLength(1, 256)),
  model: Schema.Literals(["wan-3-0-image-to-video", "wan-3-0-text-to-video"]),
  effort: EfpDesktopEffort,
  usd: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
  expires: Schema.Int,
  queue: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._:-]{1,256}$/)),
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(sealed), { onExcessProperty: "error" })
const check = Schema.decodeUnknownSync(sealed, { onExcessProperty: "error" })
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
function scopeOf({ project, session }: Pick<MediaInput, "project" | "session">) {
  return digest(JSON.stringify([process.platform === "win32" ? project.toLowerCase() : project, session]))
}

type Claim = { scope: string; job: string; expires: number; issued: string | null }

/** One unfinished video per project and session. No user text, file data or provider keys are persisted. */
export function videoRecovery(database: Database, vault: Vault) {
  const active = new Set<string>()
  const access = <A>(use: (db: DatabaseSync) => A) => {
    const value = database(db => {
      db.exec(`CREATE TABLE IF NOT EXISTS efp_video_recovery (
        scope TEXT PRIMARY KEY, job TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL,
        sealed BLOB, issued TEXT, checksum TEXT
      )`)
      db.prepare("DELETE FROM efp_video_recovery WHERE expires <= ?").run(Date.now())
      return use(db)
    })
    if (value === null) throw new Error("Video recovery unavailable")
    return value
  }

  return {
    /** Exclude competing local brokers during consent, polling and decryption. */
    enter(input: MediaInput) {
      const scope = scopeOf(input)
      if (active.has(scope)) return
      active.add(scope)
      return () => { active.delete(scope) }
    },
    pending(input: MediaInput) {
      return !!access(db => db.prepare("SELECT 1 FROM efp_video_recovery WHERE scope=?").get(scopeOf(input)))
    },
    claim(input: MediaInput): Claim | undefined {
      const scope = scopeOf(input)
      const expires = Date.now() + lifetime
      const result = access(db => db.prepare(
        "INSERT INTO efp_video_recovery(scope,job,expires) VALUES (?,?,?) ON CONFLICT DO NOTHING",
      ).run(scope, input.job, expires))
      if (result.changes === 1) return { scope, job: input.job, expires, issued: null }
    },
    /** A refusal before dispatch must not prevent a later, separately approved request. */
    abandon(claim: Claim) {
      access(db => db.prepare("DELETE FROM efp_video_recovery WHERE scope=? AND job=? AND sealed IS NULL")
        .run(claim.scope, claim.job))
    },
    async record(claim: Claim, revision: string, model: string, effort: MediaInput["effort"], usd: number,
      queue: string, settle?: VideoSettlement) {
      const { scope, job, expires } = claim
      const data = check({ kind: "efp-venice-retrieve-v1", scope, job, revision, model, effort, usd, expires, queue })
      const blob = await vault.seal(JSON.stringify(data))
      if (!blob.byteLength || blob.byteLength > 16_384) throw new Error("Video recovery unavailable")
      const persist = (db: DatabaseSync) => {
        const result = db.prepare(
          "UPDATE efp_video_recovery SET sealed=? WHERE scope=? AND job=? AND expires=? AND expires>? AND sealed IS NULL",
        ).run(blob, scope, job, expires, Date.now())
        if (result.changes !== 1) throw new Error("Video reservation lost")
      }
      if (settle) settle(usd, persist)
      else access(persist)
    },
    async load(input: MediaInput, revision: string) {
      const scope = scopeOf(input)
      const row = access(db => db.prepare(
        "SELECT job, expires, sealed, issued FROM efp_video_recovery WHERE scope=?",
      ).get(scope))
      if (!row || !(row.sealed instanceof Uint8Array) || !row.sealed.length || row.sealed.length > 16_384 ||
        (row.issued !== null && typeof row.issued !== "string")) return
      const text = await vault.open(row.sealed)
      if (!text || text.length > 2048) return
      const data = Option.getOrUndefined(decode(text))
      if (!data || data.scope !== scope || data.job !== row.job || data.expires !== row.expires ||
        data.revision !== revision || data.expires <= Date.now() || data.expires > Date.now() + lifetime) return
      return { data, claim: { scope, job: data.job, expires: data.expires, issued: row.issued } }
    },
    /** If the file never reaches disk the user may request another download of the same ticket. */
    delivered(claim: Claim, attempt: string, bytes: Buffer) {
      const result = access(db => db.prepare(`UPDATE efp_video_recovery SET issued=?, checksum=?
        WHERE scope=? AND job=? AND expires=? AND issued IS ? AND sealed IS NOT NULL`)
        .run(attempt, digest(bytes), claim.scope, claim.job, claim.expires, claim.issued))
      if (result.changes !== 1) throw new Error("Video delivery not current")
    },
    received(receipt: VideoReceipt) {
      return access(db => withProviderTransaction(db, () => {
        const row = db.prepare(`DELETE FROM efp_video_recovery
          WHERE scope=? AND issued=? AND checksum=? AND sealed IS NOT NULL RETURNING job`)
          .get(scopeOf(receipt), receipt.job, receipt.received)
        if (!row) return false
        if (typeof row.job !== "string" || db.prepare(
          "UPDATE efp_media_jobs SET status='succeeded' WHERE job=? AND status IN ('running','video-pending','succeeded')",
        ).run(row.job).changes !== 1) throw new Error("Missing video reservation")
        return true
      }))
    },
  }
}
