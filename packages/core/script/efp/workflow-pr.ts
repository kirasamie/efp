import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { Option, Schema } from "effect"
import { WorkflowGithubPrRequest, WorkflowGithubPrSnapshot } from "@opencode/schema/efp-github"
import { WorkflowRun } from "@opencode/schema/efp-workflow"
import { CodeReceipt, completeCodeSessions, validCodeAssignments } from "./workflow/code-receipt"
import { verifySavedCodeWorkspace } from "./workflow/code-workspace"
import { reviewedCommit } from "./workflow/code-publication"

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i
const reserved = /^feature\/workflow_[0-9a-f]{64}$/
const strict = { onExcessProperty: "error" } as const
const decodeRun = Schema.decodeUnknownOption(WorkflowRun, strict)
const decodeReceipt = Schema.decodeUnknownOption(CodeReceipt, strict)
const decodeSnapshot = Schema.decodeUnknownOption(WorkflowGithubPrSnapshot, strict)
const decodePulls = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  state: Schema.String,
  headRefName: Schema.String,
  headRefOid: Schema.String,
  baseRefName: Schema.String,
  baseRefOid: Schema.String,
  isCrossRepository: Schema.Boolean,
}))))

/** Only messages from trusted local checks may reach the console. */
class Blocked extends Error {}

const disabled = process.platform === "win32" ? "NUL" : "/dev/null"
const environment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:path|pathext|systemroot|windir|comspec|systemdrive|tmp|temp|tmpdir|homedrive|homepath|userprofile|home|appdata|localappdata|xdg_config_home|gh_config_dir)$/i.test(name),
  )),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: disabled,
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_TERMINAL_PROMPT: "0",
  GH_HOST: "github.com",
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
}

/** Execute a CLI directly with no stdin, inherited tokens or unfiltered diagnostics. */
function command(tool: "git" | "gh", cwd: string, args: string[], extra: Record<string, string> = {}) {
  const file = Bun.which(tool)
  if (!file) throw new Blocked("Не найден " + tool + " в PATH.")
  return new Promise<string>((resolve, reject) => {
    const child = execFile(file, args, {
      cwd, env: { ...environment, ...extra }, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) reject(new Blocked(tool + " " + args[0] + " завершился с ошибкой. Проверьте права и доступность репозитория."))
      else resolve(stdout)
    })
    child.stdin?.end()
  })
}

const gitArgs = (root: string) => [
  "--no-pager", "--no-replace-objects", "--no-optional-locks",
  "-c", "safe.directory=" + root.replaceAll("\\", "/"),
  "-c", "core.hooksPath=" + disabled, "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false",
]
const git = (root: string, ...args: string[]) => command("git", root, [...gitArgs(root), ...args])

/** Accept only a single GitHub origin, with the same destination for fetch and push. */
function originName(raw: string) {
  const name = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i
    .exec(raw.trim())?.[1]?.replace(/\.git$/i, "")
  if (!name || !repository.test(name) || /\/\.{1,2}$/.test(name)) throw new Blocked("Нужен однозначный origin на GitHub.")
  return name
}

/** Read one result only from the local Workflow service, never following redirects. */
async function readWorkflow(url: string) {
  const response = await fetch(url, {
    method: "GET", headers: { "x-efp-client": "workflow" }, redirect: "error", signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Blocked("Workflow не вернул данные запуска.")
  return response.json()
}

/** Pin both operator approval and the tested byte-for-byte patch to the candidate tree. */
async function inspect(root: string, runId: string, port: number, scratch: string) {
  const url = "http://127.0.0.1:" + port + "/api/efp/runs/" + runId
  const run = Option.getOrUndefined(decodeRun(await readWorkflow(url)))
  const receipt = Option.getOrUndefined(decodeReceipt(await readWorkflow(url + "/code-execution")))
  const workers = receipt?.subtasks?.length ?? 1
  const reusePlan = receipt?.repair?.reusePlan === true
  const planning = reusePlan ? 1 : 2
  if (!run || run.runId !== runId || run.status !== "accepted" || !run.branch || !reserved.test(run.branch) ||
      run.repoId !== createHash("sha256").update(root).digest("hex") ||
      !receipt || receipt.attemptId !== runId || !receipt.taskId || receipt.profile !== "opencode-v2" ||
      receipt.status !== "succeeded" || receipt.failure || receipt.revision !== run.baseRevision || receipt.branch !== run.branch ||
      !receipt.diff || !receipt.changedPaths.length || receipt.check !== "passed" || receipt.review !== "accepted" ||
      (receipt.batch ? !receipt.subtasks || !validCodeAssignments(receipt.batch, receipt.subtasks, receipt.changedPaths) : !!receipt.subtasks) ||
      (reusePlan && (!receipt.batch || !receipt.repair?.tree || !run.retryOf || run.retryOf !== receipt.taskId)) ||
      receipt.completedSteps !== workers + planning + 1 || !receipt.models || !receipt.criteria?.length ||
      !completeCodeSessions(receipt.sessions, receipt.subtasks?.length, reusePlan) ||
      receipt.usage?.totalAttempts !== workers + planning + 2 || receipt.phaseUsage?.analysing?.totalAttempts !== planning ||
      receipt.phaseUsage.editing?.totalAttempts !== workers || receipt.phaseUsage.reviewing?.totalAttempts !== 2) {
    throw new Blocked("Нужен завершённый запуск Workflow v2 на его зарезервированной ветке.")
  }
  const { audit, verification, humanReview } = receipt
  if (verification?.status !== "passed" || verification.failure || !verification.commands.length || !verification.finishedAt ||
      verification.commands.some((check) => check.status !== "passed" || check.exitCode !== 0 || !check.finishedAt) ||
      audit?.status !== "accepted" || audit.failure || !audit.comment?.trim() || !audit.attempted ||
      audit.startedAt < verification.finishedAt ||
      !audit.sessionId || !audit.messageId || !audit.stepId || audit.messageId === audit.stepId ||
      receipt.sessions?.some((session) => session.sessionId === audit.sessionId) ||
      humanReview?.decision !== "accept" || humanReview.decidedAt < audit.startedAt) {
    throw new Blocked("Требуются успешные проверки, независимое ревью и принятие оператором.")
  }

  const repo = originName(await git(root, "remote", "get-url", "--all", "origin"))
  if (originName(await git(root, "remote", "get-url", "--push", "--all", "origin")) !== repo) {
    throw new Blocked("Адрес для отправки отличается от origin.")
  }
  const base = (await git(root, "rev-parse", "--verify", "refs/heads/develop")).trim()
  if (base !== run.baseRevision) throw new Blocked("Локальная develop отличается от проверенного SHA.")
  const directory = await verifySavedCodeWorkspace(root, run, receipt, AbortSignal.timeout(20_000))
  // write-tree may refresh the index and materialize objects. Keep both in the disposable snapshot.
  const index = (await git(directory, "rev-parse", "--path-format=absolute", "--git-path", "index")).trim()
  const objects = (await git(root, "rev-parse", "--path-format=absolute", "--git-path", "objects")).trim()
  const snapshot = join(scratch, "objects")
  if (objects.includes(delimiter) || snapshot.includes(delimiter)) throw new Blocked("Неоднозначный путь к объектам Git.")
  await copyFile(index, join(scratch, "index"))
  const staged = (...args: string[]) => command("git", directory, [...gitArgs(directory), ...args], {
    GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: snapshot, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
  })
  const tree = (await staged("write-tree")).trim()
  if (!objectId.test(tree) || (receipt.batch && tree !== receipt.tree))
    throw new Blocked("Дерево Git расходится с проверенным результатом.")
  const diff = await staged("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
    "--no-renames", "--ignore-submodules=none", "--patch", "--unified=3", "--word-diff=none",
    "--src-prefix=a/", "--dst-prefix=b/", base, tree, "--")
  if (diff !== receipt.diff || /^(?:Binary files |GIT binary patch)/m.test(diff)) {
    throw new Blocked("Дерево Git не совпадает с принятой текстовой правкой.")
  }
  return {
    repo, base, branch: run.branch, tree, objects: [snapshot, objects].join(delimiter),
    approved: humanReview.decidedAt, checks: verification.commands.length,
  }
}

type Candidate = Awaited<ReturnType<typeof inspect>>

/** Reconstruct the accepted head locally. The server verifies both refs and records the observation. */
async function checkPull(candidate: Candidate, port: number, runId: string, pullNumber: number) {
  const origin = process.env.EFP_WORKFLOW_WEB_ORIGIN ?? "http://127.0.0.1:4176"
  const headSha = reviewedCommit(candidate.base, candidate.tree, candidate.approved).head
  const input = { pullNumber, headSha }
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/.test(origin) ||
      !Schema.is(WorkflowGithubPrRequest)(input)) throw new Blocked("Проверьте адрес Workflow и номер PR.")

  const url = "http://127.0.0.1:" + port + "/api/efp/runs/" + runId
  const response = await fetch(url + "/github-pr", {
    method: "POST", headers: { "x-efp-client": "workflow", "content-type": "application/json", origin },
    body: JSON.stringify(input), redirect: "error", signal: AbortSignal.timeout(40_000),
  })
  if (!response.ok) throw new Blocked("Workflow не смог проверить PR.")
  const snapshot = Option.getOrUndefined(decodeSnapshot(await response.json()))
  const link = "https://github.com/" + candidate.repo.toLowerCase() + "/pull/" + pullNumber
  if (!snapshot || snapshot.pullUrl !== link || snapshot.headSha !== headSha)
    throw new Blocked("Не подтверждены адрес PR и ожидаемый SHA. Проверьте отчёт запуска.")
  if (snapshot.state !== "passed") throw new Blocked("Проверки PR ещё не подтверждены (" + snapshot.state + "). Сверьте результат в Workflow.")
  const receipt = Option.getOrUndefined(decodeReceipt(await readWorkflow(url + "/code-execution")))
  const saved = receipt?.publication
  if (receipt?.attemptId !== runId || receipt.tree !== candidate.tree || saved?.pullNumber !== pullNumber ||
      saved.headSha !== headSha || saved.snapshot.headSha !== headSha || saved.snapshot.pullUrl !== link ||
      saved.snapshot.checkedAt !== snapshot.checkedAt || saved.snapshot.state !== "passed")
    throw new Blocked("Нет совпадающей сохранённой проверки принятого дерева.")
  console.log(link, headSha, snapshot.state)
}

/** Only a single matching, open, same-repository PR makes a retry idempotent. */
async function existingPull(gh: (...args: string[]) => Promise<string>, candidate: Candidate, head: string) {
  const output = await gh("pr", "list", "--repo", candidate.repo, "--head", candidate.branch, "--state", "all",
    "--limit", "2", "--json", "number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository")
  const pulls = Option.getOrUndefined(decodePulls(output))
  if (!pulls) throw new Blocked("Не удалось проверить существующий PR.")
  if (pulls.length === 0) return
  const [pr] = pulls
  if (pulls.length !== 1 || !pr || pr.isCrossRepository || pr.state !== "OPEN" || pr.headRefName !== candidate.branch ||
      pr.baseRefName !== "develop" || pr.baseRefOid !== candidate.base || pr.headRefOid !== head) {
    throw new Blocked("Найден закрытый, неоднозначный или изменившийся PR. Повторная публикация остановлена.")
  }
  return "https://github.com/" + candidate.repo + "/pull/" + pr.number
}

/** Build and send one deterministic commit without moving HEAD, the source index or any local branch. */
async function publish(candidate: Candidate, recheck: () => Promise<void>) {
  const { repo, base, branch, tree, approved, checks } = candidate
  const temporary = await mkdtemp(join(tmpdir(), "efp-workflow-pr-"))
  try {
    const gh = (...args: string[]) => command("gh", temporary, args)
    await gh("auth", "status", "--hostname", "github.com")
    await command("git", temporary, ["init", "--bare", "--template=", "--object-format=" + (base.length === 64 ? "sha256" : "sha1"), "."])
    const identity = reviewedCommit(base, tree, approved)
    const { timestamp, title } = identity
    const isolated = (...args: string[]) => command("git", temporary, [
      "-c", "credential.helper=!gh auth git-credential", "-c", "http.followRedirects=false",
      "-c", "core.hooksPath=" + temporary.replaceAll("\\", "/"), ...args,
    ], {
      GIT_ALLOW_PROTOCOL: "https", GIT_ALTERNATE_OBJECT_DIRECTORIES: candidate.objects,
      GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp,
      GIT_AUTHOR_NAME: identity.name, GIT_COMMITTER_NAME: identity.name,
      GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_EMAIL: identity.email,
    })
    const head = (await isolated("commit-tree", tree, "-p", base, "-m", title)).trim()
    if (!objectId.test(head) || head !== identity.head) throw new Blocked("Не удалось подтвердить коммит.")
    const target = "https://github.com/" + repo + ".git"
    const ref = "refs/heads/" + branch
    const remote = async () => {
      const refs = (await isolated("ls-remote", "--refs", target, "refs/heads/develop", ref)).trim().split(/\r?\n/)
      if (!refs.includes(base + "\trefs/heads/develop")) throw new Blocked("Удалённая develop отличается от проверенного SHA.")
      const current = refs.find((line) => line.endsWith("\t" + ref))
      if (current && current !== head + "\t" + ref) throw new Blocked("Удалённая ветка уже содержит другой коммит.")
      return !!current
    }

    // Reject even a fast-forward if someone created the branch between ls-remote and the push advertisement.
    await writeFile(join(temporary, "pre-push"), [
      "#!/bin/sh",
      "read -r local_ref local_sha remote_ref remote_sha || exit 1",
      '[ "$local_sha" = "' + head + '" ] && [ "$remote_ref" = "' + ref + '" ] && [ "$remote_sha" = "' + "0".repeat(head.length) + '" ] || exit 1',
      "if read -r extra; then exit 1; fi",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o700, flag: "wx" })

    const existing = await existingPull(gh, candidate, head)
    await recheck()
    if (!(await remote())) {
      if (existing) throw new Blocked("Ветка существующего PR удалена.")
      await isolated("push", "--porcelain", target, head + ":" + ref)
    }
    console.log("Commit SHA", head)
    if (existing) return existing
    await recheck()
    if (!(await remote())) throw new Blocked("Нет подтверждения удалённой ветки.")
    const body = [
      "### Issue for this PR", "", "No issue linked.", "",
      "### Type of change", "", "- [x] New feature", "",
      "### What does this PR do?", "", "Applies the operator-approved Workflow patch for tree " + tree + " against develop at " + base + ".", "",
      "### How did you verify your code works?", "", "Local checks passed (" + checks + "). The staged patch passed independent review and operator approval.", "",
      "### Screenshots / recordings", "", "No attachments.", "",
      "### Checklist", "", "- [x] I have tested my changes locally", "- [x] I have not included unrelated changes in this PR",
    ].join("\n")
    // GitHub cannot atomically create against two expected SHAs. Keep the result in draft for a maintainer.
    const output = await gh("pr", "create", "--draft", "--repo", repo, "--base", "develop", "--head", branch, "--title", title, "--body", body)
    const url = output.trim()
    if (url.startsWith("https://github.com/" + repo + "/pull/") && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url))
      console.log("Создан черновик. До проверки обеих ревизий оставьте его в этом состоянии.", url)
    const created = await existingPull(gh, candidate, head)
    if (!created) throw new Blocked("GitHub пока не подтвердил PR. Безопасно повторите ту же команду.")
    return created
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** Preview by default. Both the exact destination and tree must be explicitly supplied to publish. */
async function main() {
  const args = Bun.argv.slice(2)
  const [runId, action, target, tree] = args
  if (!runId || !/^[0-9a-z-]{1,80}$/i.test(runId) ||
      !(args.length === 1 || (args.length === 3 && action === "--check" && target && /^[1-9]\d{0,9}$/.test(target)) ||
        (args.length === 4 && action === "--publish" && target && repository.test(target) && tree && objectId.test(tree)))) {
    throw new Blocked("node script/efp/dev.mjs workflow-pr <runId> [--publish <owner/repo> <treeSHA> | --check <number>]")
  }
  const port = Number(process.env.EFP_WORKFLOW_PORT ?? 4318)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Blocked("Недопустимый EFP_WORKFLOW_PORT.")
  const root = await realpath(process.env.EFP_WORKFLOW_REPO ?? process.cwd())
  const scratch = await mkdtemp(join(tmpdir(), "efp-workflow-tree-"))
  try {
    await mkdir(join(scratch, "objects"))
    const candidate = await inspect(root, runId, port, scratch)
    console.log("Origin", candidate.repo)
    console.log("Base SHA", candidate.base)
    console.log("Tree SHA", candidate.tree)
    console.log(candidate.branch + " → develop")
    if (!action) return
    if (action === "--check") return await checkPull(candidate, port, runId, Number(target))
    if (target !== candidate.repo || tree !== candidate.tree) throw new Blocked("Подтверждённые репозиторий или дерево изменились.")
    const link = await publish(candidate, async () => {
      const current = await inspect(root, runId, port, scratch)
      if (JSON.stringify(current) !== JSON.stringify(candidate)) throw new Blocked("Контекст запуска изменился.")
    })
    console.log(link)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Blocked ? error.message : "Проверьте доступность локального Workflow и состояние рабочего дерева.")
  process.exitCode = 1
})
