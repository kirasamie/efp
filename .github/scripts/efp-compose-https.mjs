import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { request as upstream } from "node:http"
import { createServer, request } from "node:https"
import { setTimeout as delay } from "node:timers/promises"

// Only on a disposable runner. No publisher, remote DNS, live OAuth callback or profile is used.
const env = process.env
const name = env.COMPOSE_PROJECT_NAME
assert.equal(env.GITHUB_ACTIONS, "true")
assert.equal(name, "efp-ci-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT + "-restored")
const pem = execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-noenc",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-days",
    "1",
    "-subj",
    "/CN=efp.test",
    "-addext",
    "subjectAltName=DNS:efp.test",
    "-out",
    "-",
    "-keyout",
    "-",
  ],
  { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000 },
)
const key = pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/)?.[0]
const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0]
assert.ok(key && cert)

let host
const tls = createServer({ key, cert }, (req, res) => {
  if (req.headers.host !== host || !/^\/efp\/(?:login|pair|oauth\/(?:github|google)\/start)$/.test(req.url))
    return res.writeHead(400).end()
  const headers = { host, "x-forwarded-proto": "https" }
  for (const entry of ["accept", "x-efp-tab", "origin"]) if (req.headers[entry]) headers[entry] = req.headers[entry]
  const outgoing = upstream(
    { hostname: "127.0.0.1", port: 4319, path: req.url, headers, method: req.method, agent: false },
    (response) => {
      res.writeHead(response.statusCode, response.headers)
      response.on("error", () => res.destroy())
      response.pipe(res)
    },
  )
  outgoing.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()))
  req.on("error", () => outgoing.destroy())
  outgoing.end()
})
await new Promise((ok, fail) => {
  tls.on("error", fail)
  tls.listen(0, "127.0.0.1", ok)
})
const port = tls.address().port
host = "efp.test:" + port
const origin = "https://" + host
const github = randomUUID()
const google = randomUUID()
const input = JSON.stringify({
  github: { client: "fixture-github", owner: "1234", secret: github },
  google: { client: "fixture-google", owner: "5678", secret: google },
})
function clean(value) {
  assert.ok(!value.includes(github) && !value.includes(google), "Unexpected input in HTTPS diagnostics")
}
function viaTLS(path, method = "GET", from = origin) {
  return new Promise((ok, fail) => {
    const call = request(
      {
        hostname: "127.0.0.1",
        port,
        servername: "efp.test",
        ca: cert,
        path,
        method,
        agent: false,
        signal: AbortSignal.timeout(6000),
        headers: { host, origin: from, accept: "application/json", "x-efp-tab": randomBytes(32).toString("hex") },
      },
      async (response) => {
        try {
          const body = Buffer.concat(await Array.fromAsync(response)).toString()
          clean(body)
          ok({ status: response.statusCode, headers: response.headers, body })
        } catch {
          fail(new Error("Cannot read HTTPS response"))
        }
      },
    )
    call.on("error", fail)
    call.end()
  })
}
// Hold Host and Origin constant. The forwarder's transport indication must be checked on both routers.
function direct(path, proto) {
  return new Promise((ok, fail) => {
    const call = upstream(
      {
        hostname: "127.0.0.1",
        port: 4319,
        path,
        method: path === "/efp/login" ? "GET" : "POST",
        agent: false,
        signal: AbortSignal.timeout(6000),
        headers: {
          host,
          origin,
          accept: "application/json",
          "x-efp-tab": randomBytes(32).toString("hex"),
          ...(proto === undefined ? {} : { "x-forwarded-proto": proto }),
        },
      },
      (res) => {
        res.resume()
        ok(res.statusCode)
      },
    )
    call.on("error", fail)
    call.end()
  })
}
function send(expected, ...options) {
  const result = spawnSync(process.execPath, ["script/efp/docker/access.mjs", "web", name, "--stdin", ...options], {
    input,
    encoding: "utf8",
    timeout: 40_000,
  })
  clean(result.stdout + result.stderr)
  assert.equal(result.status, expected)
}
function compose(...args) {
  return spawnSync("docker", ["compose", ...args], { encoding: "utf8", timeout: 210_000 })
}
try {
  env.COMPOSE_FILE = "compose.yaml:compose.web-https.yaml:compose.web-updates.yaml"
  env.EFP_WEB_HTTPS_ORIGIN = origin
  assert.equal(compose("up", "-d", "--no-build", "--no-deps", "web").status, 0)
  for (let n = 0; ; n++) {
    if (compose("exec", "-T", "web", "node", "script/efp/docker/access-input.mjs", "web").status === 0) break
    if (n === 20) throw new Error("Missing Web operator socket")
    await delay(500)
  }
  send(1)
  send(1, "--origin", "https://other.test")
  assert.equal((await viaTLS("/efp/login")).status, 502)
  send(0, "--origin", origin)
  assert.equal(compose("up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "180", "web").status, 0)
  const login = await viaTLS("/efp/login")
  const live = compose("exec", "-T", "web", "efp-web-status")
  assert.equal(live.status, 0)
  assert.equal(JSON.parse(live.stdout).revision, env.GITHUB_SHA)
  assert.equal(login.status, 200)
  assert.deepEqual(JSON.parse(login.body), { providers: ["github", "google"], pairing: false })
  assert.equal(
    (await fetch("http://127.0.0.1:4319/efp/login", { redirect: "error", signal: AbortSignal.timeout(5000) })).status,
    403,
  )
  for (const path of ["/efp/login", "/efp/oauth/github/start"]) {
    for (const proto of [undefined, "http"]) assert.equal(await direct(path, proto), 403)
  }
  assert.equal((await viaTLS("/efp/login", "GET", "https://other.test")).status, 403)
  assert.equal((await viaTLS("/efp/pair", "POST")).status, 401)
  const disabled = compose("exec", "-T", "web", "efp-pair")
  assert.equal(disabled.status, 1)
  assert.ok(disabled.stderr.includes("Pairing is disabled"))
  for (const id of ["github", "google"]) {
    const response = await viaTLS("/efp/oauth/" + id + "/start", "POST")
    assert.equal(response.status, 200)
    const cookie = response.headers["set-cookie"]?.[0] ?? ""
    assert.ok(cookie.startsWith("__Host-efp-login-") && cookie.includes("; Secure") && cookie.includes("; HttpOnly"))
    const query = new URL(JSON.parse(response.body).url).searchParams
    assert.ok(query.get("client_id") === "fixture-" + id)
    assert.ok(query.get("redirect_uri") === origin + "/efp/oauth/" + id + "/callback")
  }
  assert.equal(compose("exec", "-T", "web", "efp-pair", "revoke").status, 0)
  const logs = compose("logs", "--no-color", "web")
  assert.equal(logs.status, 0)
  clean(logs.stdout + logs.stderr)
  console.log(
    "Web HTTPS verified: TLS, both owner callback URLs, wrong origin denied, pairing disabled, revoke available",
  )
} finally {
  tls.closeAllConnections()
  tls.close()
}
