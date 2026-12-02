---
name: push
description: Publish an EFP feature with the project Gitflow and open a named next feature branch. Use for /push with a next branch name or an explicit request to publish an EFP feature and start its successor.
---

# EFP push

Use in the EFP repository. Read the EFP Gitflow section of `AGENTS.md` and the current `docs/efp/RELEASE-PLAN.md`.

1. Treat the argument as the **next** branch name. Accept `workflow_git_start` or `feature/workflow_git_start` and normalize to `feature/<lowercase_snake_case>`. Validate the full ref with `git check-ref-format --branch`. If no name was supplied, use the next agreed name from the release plan when it is unambiguous. Otherwise ask.
2. Verify the working directory, current feature, expected `origin`, remote refs, and staged and unstaged changes. Review the intended diff. Commit only the agreed work with a conventional title and run the applicable checks. Keep unrelated changes, credentials, local state and private references out of the commit.
3. Push the current feature to `origin` with its explicit ref and normal Git hooks. Open or reuse its PR into `develop` using the target repository's current PR template. Read conversation comments, review comments, review decisions, labels and CI for the current PR head. Treat bot comments as findings to verify against the repository rules. Resolve issues within scope, then refresh checks and bot status. A green check alone does not clear an active compliance finding.
4. When integration into `develop` is authorized, integrate through the PR and fetch the confirmed remote tip. Verify that EFP post-merge CI, the OpenCode web build, and the service smoke test succeeded on that exact SHA. Create and check out the next feature from the verified `develop` SHA. If the named branch already exists, verify that it contains the confirmed base before switching. Preserve its commits and report any mismatch. If integration is pending, report the PR and the pending base.
5. Any promotion to `main` requires separate maintainer authorization and a successful independent regression report for the deployed `develop` SHA that will be promoted. Require a completed `EFP release security` push run on `develop` for exactly that SHA, with conclusion `success` and uploaded evidence. HIGH or CRITICAL findings, a failed scan, or missing evidence block the release. Promote the reviewed SHA by fast-forward after all gates pass. Report the pushed SHA, PR, CI result and next branch base.

Example `/push workflow_git_start` publishes the active feature and names its successor `feature/workflow_git_start`.
