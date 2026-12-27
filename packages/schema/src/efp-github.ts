import { Schema } from "effect"

const HeadSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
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
