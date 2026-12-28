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
