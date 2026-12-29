import { confirmedPrCheck, type WorkflowGithubPublication } from "@opencode/schema/efp-github"
import { createHash } from "node:crypto"

/** Reproduce the exact Git object published by workflow-pr so another commit cannot authorize paid CI repair. */
export function reviewedCommit(base: string, tree: string, approved: number) {
  const name = "EFP Workflow"
  const email = "workflow@localhost"
  const date = Math.floor(approved / 1000) + " +0000"
  const identity = name + " <" + email + "> " + date
  const title = "feat(efp): apply reviewed workflow change " + tree.slice(0, 12)
  const body = ["tree " + tree, "parent " + base, "author " + identity, "committer " + identity, "", title, ""].join("\n")
  const head = createHash(base.length === 64 ? "sha256" : "sha1")
    .update("commit " + Buffer.byteLength(body) + "\0").update(body).digest("hex")
  return { name, email, timestamp: "@" + date, title, head }
}

/** Keep evidence during an outage without authorizing delivery. Never trust a marker from the caller. */
export function recordPublication(next: WorkflowGithubPublication, old?: WorkflowGithubPublication): WorkflowGithubPublication {
  const { headSha, pullNumber, snapshot } = next
  const current = { headSha, pullNumber, snapshot }
  if (!old || old.pullNumber !== pullNumber || old.headSha !== headSha ||
      old.snapshot.checkedAt > snapshot.checkedAt || (snapshot.headSha && snapshot.headSha !== headSha)) return current
  const checkedAt = confirmedPrCheck(old)
  const preMerge = checkedAt && old.snapshot.pullUrl ? { checkedAt, headSha, pullUrl: old.snapshot.pullUrl } :
    old.snapshot.state === "unavailable" ? old.preMerge : undefined
  if (!preMerge || preMerge.headSha !== headSha || preMerge.checkedAt > old.snapshot.checkedAt ||
      !preMerge.pullUrl.endsWith("/pull/" + pullNumber) || (snapshot.pullUrl && snapshot.pullUrl !== preMerge.pullUrl))
    return current
  const saved = { ...current, preMerge }
  if (snapshot.state === "unavailable" && !snapshot.merged) return saved
  return snapshot.merged && confirmedPrCheck(saved) ? saved : current
}
