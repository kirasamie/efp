import { WorkflowDeliveryRunId, WorkflowGithubRepository, confirmedPrCheck } from "@opencode/schema/efp-github"
import { WorkflowRun } from "@opencode/schema/efp-workflow"
import { Schema } from "effect"
import { acceptedChange } from "../workflow/code-approval"
import { reviewedCommit } from "../workflow/code-publication"
import { CodeReceipt } from "../workflow/code-receipt"
import { DeliveryError, type WebWorkflowProof } from "./delivery"

/** The selector comes from an operator command. A browser cannot supply a workflow host, port or token. */
export interface WorkflowSelection {
  readonly runId: string
  readonly port: number
}

const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
const matchesSha = Schema.is(sha)
const identity = Schema.Struct({ id: Schema.Int, full_name: Schema.String })
const ref = Schema.Struct({ ref: Schema.String, sha, repo: identity })
const readPull = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  number: Schema.Int,
  merged: Schema.Boolean,
  merged_at: Schema.NullOr(Schema.String),
  merge_commit_sha: Schema.NullOr(sha),
  state: Schema.String,
  draft: Schema.Boolean,
  base: ref,
  head: ref,
})))
const readComparison = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  status: Schema.String,
  ahead_by: Schema.Int,
  behind_by: Schema.Int,
  base_commit: Schema.Struct({ sha }),
  merge_base_commit: Schema.Struct({ sha }),
})))

const run = Schema.decodeUnknownSync(Schema.fromJsonString(WorkflowRun), { onExcessProperty: "error" })
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(CodeReceipt), { onExcessProperty: "error" })

/** Read bounded local evidence without authentication material, redirects, proxy settings or model calls. */
async function local(path: string) {
  const response = await fetch(path, {
    method: "GET", headers: { "x-efp-client": "workflow" }, credentials: "omit", redirect: "error",
    signal: AbortSignal.timeout(10_000), proxy: false,
  })
  const stream = response.body?.getReader()
  if (!stream) throw new Error("Missing workflow evidence")
  const parts: Uint8Array[] = []
  let length = 0
  try {
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json")
      throw new Error("Unavailable workflow")
    while (true) {
      const part = await stream.read()
      if (part.done) break
      length += part.value.byteLength
      if (length > 2_097_152) throw new Error("Invalid workflow evidence")
      parts.push(part.value)
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts))
  } finally {
    await stream.cancel().catch(() => undefined)
  }
}

/** Rebuild the published commit from the accepted Git tree, even when the working branch is gone. */
async function acceptedPull(selection: WorkflowSelection, repository: string) {
  const { runId, port } = selection
  if (!Schema.is(WorkflowDeliveryRunId)(runId) || !Schema.is(WorkflowGithubRepository)(repository) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid workflow selector")
  const url = "http://127.0.0.1:" + port + "/api/efp/runs/" + runId
  const task = run(await local(url))
  const code = receipt(await local(url + "/code-execution"))
  const approval = acceptedChange(runId, task, code)
  const saved = code.publication
  if (typeof approval === "string" || !code.tree || !matchesSha(code.tree) || !matchesSha(task.baseRevision) || !saved)
    throw new Error("Missing approved tree")
  const { pullNumber, headSha, snapshot } = saved
  const checkedAt = confirmedPrCheck(saved)
  if (!checkedAt || checkedAt < approval.approved ||
      reviewedCommit(task.baseRevision, code.tree, approval.approved).head !== headSha ||
      snapshot.pullUrl !== "https://github.com/" + repository.toLowerCase() + "/pull/" + pullNumber)
    throw new Error("Unconfirmed publication")
  return { pullNumber, headSha, checkedAt, branch: approval.branch }
}

type ReadGithub = (path: string) => Promise<string>

/** The second page omits file patches. Only the exact common ancestor proves inclusion. */
async function included(get: ReadGithub, commit: string, revision: string) {
  if (commit === revision) return true
  const result = readComparison(await get("/compare/" + commit + "..." + revision + "?per_page=1&page=2"))
  return result.status === "ahead" && result.ahead_by > 0 && result.behind_by === 0 &&
    result.base_commit.sha === commit && result.merge_base_commit.sha === commit
}

/** Tie one accepted PR to the main push. An open PR, unrelated merge, squash without ancestry or fork fails closed. */
export async function verifyWorkflowDelivery(
  selection: WorkflowSelection, repository: string, repoId: number, revision: string, get: ReadGithub,
): Promise<WebWorkflowProof> {
  const expected = await acceptedPull(selection, repository).catch(() => {
    throw new DeliveryError({ reason: "workflow" })
  })
  if (!matchesSha(revision)) throw new DeliveryError({ reason: "changed" })
  const pull = readPull(await get("/pulls/" + expected.pullNumber))
  if (pull.number !== expected.pullNumber || pull.head.sha !== expected.headSha || pull.head.ref !== expected.branch ||
      pull.base.ref !== "develop" || [pull.base, pull.head].some(part =>
        part.repo.id !== repoId || part.repo.full_name.toLowerCase() !== repository.toLowerCase()))
    throw new DeliveryError({ reason: "workflow" })
  const merge = pull.merge_commit_sha
  const mergedAt = Date.parse(pull.merged_at ?? "")
  if (pull.draft || !pull.merged || pull.state !== "closed" || !merge || !Number.isFinite(mergedAt) ||
      Math.floor(expected.checkedAt / 1000) > Math.floor(mergedAt / 1000))
    throw new DeliveryError({ reason: "merge" })
  if (!await included(get, expected.headSha, merge) || !await included(get, merge, revision))
    throw new DeliveryError({ reason: "lineage" })
  return { runId: selection.runId, pull: expected.pullNumber, head: expected.headSha, merge, checkedAt: expected.checkedAt }
}
