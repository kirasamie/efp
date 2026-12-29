import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { localEngine, localEnvironment } from "./engine.mjs"
import { chat, verifyChat } from "./verify-chat.mjs"

/** Continue the existing disposable restore scenario. No real accounts, secrets or external model traffic. */
export async function verifyAccess({ compose, request, pair, workflow, web, client }) {
  const name = process.env.COMPOSE_PROJECT_NAME
  assert.equal(process.env.GITHUB_ACTIONS, "true")
  assert.equal(name, "efp-ci-" + process.env.GITHUB_RUN_ID + "-" + process.env.GITHUB_RUN_ATTEMPT + "-restored")
  const [github, google, decision, developer, reviewer] = Array.from({ length: 5 }, () => randomUUID())
  const markers = [github, google, decision, developer, reviewer]
  const clean = (value) =>
    assert.ok(
      markers.every((marker) => !value.includes(marker)),
      "Unexpected operator input in output",
    )
  const registration = {
    github: { client: "offline-github", owner: "1234", secret: github },
    google: { client: "offline-google", owner: "5678", secret: google },
  }
  const connection = (key, model) => ({
    provider: "fixture",
    baseURL: "https://fixture.invalid/v1",
    model,
    key,
    currency: "USD",
  })
  const access = {
    decision: connection(decision, "text-balanced"),
    developer: connection(developer, "text-light"),
    reviewer: connection(reviewer, "text-balanced"),
  }
  const profile = JSON.parse(await readFile("docs/efp/routing-profile.example.json", "utf8"))
  profile.taskBudget = { currency: "USD", limit: 5 }
  execFileSync(
    "docker",
    ["compose", "exec", "-T", "workflow", "sh", "-ec", "umask 077; set -C; cat > /data/routing.json"],
    { input: JSON.stringify(profile) },
  )

  const credentials = ["AI_API_KEY", "EFP_DEVELOPER_AI_API_KEY", "GH_TOKEN"]
  for (const key of credentials) process.env[key] = randomUUID()
  const tools = [localEnvironment(), localEngine(process.cwd()).env]
  for (const key of credentials) {
    assert.ok(tools.every((env) => !Object.hasOwn(env, key)))
    delete process.env[key]
  }
  const up = (...args) => execFileSync("docker", ["compose", "up", "-d", "--no-build", ...args], { timeout: 210000 })
  up()
  async function ready(service) {
    for (let n = 0; ; n++) {
      const probe = spawnSync(
        "docker",
        ["compose", "exec", "-T", service, "node", "script/efp/docker/access-input.mjs", service],
        { timeout: 8000, encoding: "utf8" },
      )
      if (probe.status === 0) break
      if (n === 20) throw new Error("Missing operator socket for " + service)
      await delay(500)
    }
  }
  await ready("web")
  await ready("workflow")

  function send(service, data, expect) {
    const input = JSON.stringify(data)
    const result = spawnSync(process.execPath, ["script/efp/docker/access.mjs", service, name, "--stdin"], {
      input,
      encoding: "utf8",
      timeout: 40000,
    })
    clean(result.stdout + result.stderr)
    assert.equal(result.status, expect === "accepted" ? 0 : 1, result.stderr)
    if (expect === "invalid") assert.ok(result.stderr.includes("still waiting"))
    if (expect === "closed") assert.ok(result.stderr.includes("not waiting"))
  }
  send("web", { github: { client: "offline", secret: github } }, "invalid")
  send("web", { chat: { ...chat, key: github } }, "invalid")
  send("web", { ...registration, chat: { ...chat, autoModels: { high: "unpriced" } } }, "invalid")
  send("workflow", { ...access, developer: { key: developer } }, "invalid")
  send("workflow", { ...access, decision: { ...access.decision, baseURL: "https:///v1" } }, "invalid")
  for (const url of [web + "/efp/login", workflow + "/health"]) {
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(3000) }))
  }
  send("web", { ...registration, chat }, "accepted")
  send("workflow", access, "accepted")
  up("--wait", "--wait-timeout", "180")
  send("web", registration, "closed")
  send("workflow", access, "closed")

  const login = await (await request(web, "/efp/login")).json()
  clean(JSON.stringify(login))
  assert.deepEqual(login, { providers: ["github", "google"], pairing: true })
  for (const [service, owner] of Object.entries(registration)) {
    const response = await request(web, "/efp/oauth/" + service + "/start", {
      method: "POST",
      headers: { accept: "application/json", "x-efp-tab": randomBytes(32).toString("hex") },
    })
    const { url } = await response.json()
    clean(url)
    const query = new URL(url).searchParams
    assert.equal(query.get("client_id"), owner.client)
    assert.equal(query.get("redirect_uri"), web + "/efp/oauth/" + service + "/callback")
  }
  await verifyChat({
    compose,
    request,
    pair,
    web,
    async restart() {
      checkCredentials("web")
      up("--force-recreate", "--no-deps", "web")
      await ready("web")
      send("web", { chat }, "accepted")
      up("--wait", "--wait-timeout", "180", "--no-deps", "web")
    },
  })
  const repository = await (await request(workflow, "/api/efp/repository", { headers: client })).json()
  const run = await (
    await request(workflow, "/api/efp/runs", {
      method: "POST",
      headers: client,
      status: 201,
      body: {
        requestId: randomUUID(),
        repoId: repository.repoId,
        expectedBaseRevision: repository.baseRevision,
        task: "Change title in banner.ts to 3",
      },
    })
  ).json()
  const quote = await (
    await request(workflow, "/api/efp/runs/" + run.runId + "/code-execution", {
      method: "POST",
      headers: client,
      body: { action: "estimate", effort: "standard" },
    })
  ).json()
  clean(JSON.stringify(quote))
  assert.equal(quote.status, "pending", quote.failure)
  assert.ok(quote.budget?.quoteId && quote.budget.estimateMicros > 0, quote.failure)
  assert.equal(quote.budget.reservedMicros, 0)
  assert.equal(quote.budget.currency, "USD")
  for (const role of ["developer", "reviewer"]) {
    assert.ok(
      quote.budget.requests.some(
        (slot) => slot.role === role && slot.modelId === access[role].model && slot.choice === "connection",
      ),
    )
  }
  console.log("Offline quote for three roles remained pending with zero reserved funds")
  function checkCredentials(service) {
    clean(compose("logs", "--no-color", service))
    const id = compose("ps", "--quiet", service)
    clean(execFileSync("docker", ["inspect", "--format", "{{json .Config.Env}}", id], { encoding: "utf8" }))
    const files = spawnSync(
      "docker",
      [
        "compose",
        "exec",
        "-T",
        service,
        "rg",
        "--no-ignore",
        "--hidden",
        "-a",
        "-q",
        "-F",
        "-f",
        "-",
        "/workspace",
        "/data",
      ],
      { input: markers.join("\n") + "\n", timeout: 20000 },
    )
    assert.equal(files.status, 1, "Expected no operator credentials in data or project volumes")
  }
  checkCredentials("web")
  checkCredentials("workflow")
  console.log("Operator input verified for both services, two local OAuth starts, invalid and repeated input rejected")
}
