import { WorkflowGithubRepository } from "@opencode/schema/efp-github"
import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { Effect, Layer, Schema } from "effect"
import { DeliveryError, WebBuildSource, type ReleaseArchive, type WebCandidate } from "./delivery"
import { verifyWorkflowDelivery, type WorkflowSelection } from "./workflow-delivery"

const id = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
const repo = Schema.Struct({ id, full_name: Schema.String })
const branch = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  ref: Schema.Literal("refs/heads/main"), object: Schema.Struct({ type: Schema.Literal("commit"), sha }),
})))
const runs = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  total_count: Schema.Literal(1),
  workflow_runs: Schema.Array(Schema.Struct({
    id, run_attempt: id, event: Schema.Literal("push"), head_branch: Schema.Literal("main"), head_sha: sha,
    path: Schema.Literal(".github/workflows/efp-workflow.yml"),
    status: Schema.Literal("completed"), conclusion: Schema.Literal("success"),
    repository: repo, head_repository: repo,
  })),
})))
const artifacts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  total_count: id,
  artifacts: Schema.Array(Schema.Struct({
    id, name: Schema.String, size_in_bytes: id, digest: Schema.NullOr(Schema.String), expired: Schema.Boolean,
    workflow_run: Schema.Struct({ id, repository_id: id, head_repository_id: id, head_branch: Schema.String, head_sha: sha }),
  })),
})))

/** Only the host's read-only GitHub CLI command inherits an optional GH_TOKEN. No token is sent to Workflow. */
function api(path: string, limit = 2_097_152) {
  const file = Bun.which("gh")
  if (!file) throw new Error("Missing GitHub CLI")
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:path|pathext|systemroot|windir|comspec|systemdrive|tmp|temp|tmpdir|homedrive|homepath|userprofile|home|appdata|localappdata|xdg_config_home|gh_config_dir|gh_token)$/i.test(key),
  ))
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(file, ["api", "--hostname", "github.com", "--method", "GET", path], {
      cwd: homedir(), encoding: "buffer", windowsHide: true, timeout: 120_000, maxBuffer: limit,
      env: { ...env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1" },
    }, (error, output) => error ? reject(new Error("GitHub read failed")) : resolve(output))
    child.stdin?.end()
  })
}

async function resolveLatest(repository: string, selection?: WorkflowSelection): Promise<WebCandidate> {
  const root = "repos/" + repository
  const get = async (path: string) => (await api(root + path)).toString("utf8")
  const revision = branch(await get("/git/ref/heads/main")).object.sha
  const filter = "?branch=main&event=push&head_sha=" + revision + "&per_page=2"
  const matches = runs(await get("/actions/workflows/efp-workflow.yml/runs" + filter)).workflow_runs
  const run = matches[0]
  if (!run || matches.length !== 1 || run.head_sha !== revision || run.repository.id !== run.head_repository.id ||
    [run.repository, run.head_repository].some(item => item.full_name.toLowerCase() !== repository.toLowerCase()))
    throw new Error("Untrusted run")
  const workflow = selection && await verifyWorkflowDelivery(selection, repository, run.repository.id, revision, get)
  const list = artifacts(await get("/actions/runs/" + run.id + "/artifacts?per_page=100"))
  if (list.total_count !== list.artifacts.length) throw new Error("Incomplete artifact list")

  function select(name: string, limit: number): ReleaseArchive | undefined {
    const exact = list.artifacts.filter(item => item.name === name)
    const entry = exact[0]
    if (!entry) return
    const owner = entry.workflow_run
    if (exact.length !== 1 || entry.expired || entry.size_in_bytes > limit || owner.id !== run.id ||
        owner.repository_id !== run.repository.id || owner.head_repository_id !== run.repository.id ||
        owner.head_sha !== revision || owner.head_branch !== "main" || !entry.digest ||
        !/^sha256:[a-f0-9]{64}$/.test(entry.digest)) throw new Error("Invalid artifact")
    return { id: entry.id, bytes: entry.size_in_bytes, sha256: entry.digest.slice(7) }
  }
  const client = select("EFP-Web-" + revision, 128 * 1024 * 1024)
  if (!client) throw new Error("Missing Web build")
  const report = select("EFP-Dependencies-" + revision, 32 * 1024 * 1024)
  return { revision, run: run.id, attempt: run.run_attempt, client, ...(report && { report }), ...(workflow && { workflow }) }
}

/** Accept only a literal operator-selected repository, the main push workflow and artifacts of that same run. */
export function githubDelivery(repository: string, selection?: WorkflowSelection) {
  if (!Schema.is(WorkflowGithubRepository)(repository)) throw new Error("Expected owner/repository")
  const unavailable = (error: unknown) => error instanceof DeliveryError ? error : new DeliveryError({ reason: "source" })
  return Layer.succeed(WebBuildSource, WebBuildSource.of({
    latest: Effect.tryPromise({ try: () => resolveLatest(repository, selection), catch: unavailable }),
    current: async expected => {
      try {
        const latest = await resolveLatest(repository, selection)
        if (JSON.stringify(latest) !== JSON.stringify(expected)) return false
        const head = await api("repos/" + repository + "/git/ref/heads/main")
        return branch(head.toString("utf8")).object.sha === expected.revision
      } catch {
        return false
      }
    },
    download: archive => Effect.tryPromise({
      try: () => api("repos/" + repository + "/actions/artifacts/" + archive.id + "/zip", archive.bytes + 1),
      catch: unavailable,
    }),
  }))
}
