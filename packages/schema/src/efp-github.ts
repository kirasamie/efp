import { Schema } from "effect"

const HeadSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
/** A literal owner/name pair for GitHub REST paths and operator commands. */
export const WorkflowGithubRepository = Schema.String.check(
  Schema.isPattern(/^[a-z\d][a-z\d-]{0,38}\/(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i),
)

/** Match the host publication command and exclude shell options and path segments. */
export const WorkflowDeliveryRunId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$/))

const GithubLink = Schema.String.check(
  Schema.isPattern(
    /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull\/\d+(?:#(?:issuecomment|discussion_r|pullrequestreview)[-_]?\d+)?|actions\/runs\/\d+)$/,
  ),
)

/** Identifies the expected GitHub PR revision independently of the workflow base commit. */
export const WorkflowGithubPrRequest = Schema.Struct({
  pullNumber: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  headSha: HeadSha,
})
export type WorkflowGithubPrRequest = typeof WorkflowGithubPrRequest.Type

/** Safe read-only snapshot for an exact PR head with normalized findings and GitHub links. */
export const WorkflowGithubPrSnapshot = Schema.Struct({
  merged: Schema.optionalKey(Schema.Literal(true)),
  state: Schema.Literals(["passed", "pending", "blocked", "unavailable", "stale"]),
  pullUrl: Schema.NullOr(GithubLink),
  headSha: Schema.NullOr(HeadSha),
  checkedAt: Schema.Int,
  findings: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      /** Only a completed required workflow with an explicit failure is actionable. */
      failedWorkflow: Schema.optionalKey(Schema.Literal(true)),
      state: Schema.Literals(["passed", "pending", "blocked", "info"]),
      url: Schema.NullOr(GithubLink),
    }),
  ),
})
export type WorkflowGithubPrSnapshot = typeof WorkflowGithubPrSnapshot.Type

/** A merged PR may retain the prior successful check for that exact head without changing its current verdict. */
export const WorkflowGithubPublication = Schema.Struct({
  ...WorkflowGithubPrRequest.fields,
  snapshot: WorkflowGithubPrSnapshot,
  preMerge: Schema.optionalKey(Schema.Struct({
    checkedAt: Schema.Int.check(Schema.isGreaterThan(0)),
    headSha: HeadSha,
    pullUrl: GithubLink,
  })),
})
export type WorkflowGithubPublication = typeof WorkflowGithubPublication.Type

/** A historical check is usable only after GitHub has confirmed the exact PR and head as merged. */
export function confirmedPrCheck({ headSha, pullNumber, snapshot, preMerge }: WorkflowGithubPublication) {
  if (snapshot.headSha !== headSha || !snapshot.pullUrl?.endsWith("/pull/" + pullNumber) ||
      snapshot.checkedAt <= 0 || snapshot.findings.some(({ state }) => state === "blocked" || state === "pending")) return
  if (!snapshot.merged) return snapshot.state === "passed" ? snapshot.checkedAt : undefined
  if (snapshot.state === "blocked" && preMerge && preMerge.headSha === headSha &&
      preMerge.pullUrl === snapshot.pullUrl && preMerge.checkedAt <= snapshot.checkedAt) return preMerge.checkedAt
}
