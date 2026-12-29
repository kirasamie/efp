import { existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { startWorkflowServer } from "./workflow-server"
import { containerAccess } from "./container-access"
import { readWorkflowAccess } from "./workflow/container-access"

const port = 4176
const origin = process.env.EFP_WORKFLOW_WEB_ORIGIN ?? "http://127.0.0.1:4176"
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin !== origin)
  throw new Error("Invalid EFP_WORKFLOW_WEB_ORIGIN")
const host = new URL(origin).host

/** Snapshot the trusted Vite output once. No request path is ever passed to the filesystem. */
async function loadSite() {
  const root = join(import.meta.dir, "../../../app/efp-workflow/dist")
  const assets = join(root, "assets")
  const files = new Map<string, Blob>()
  const index = new Blob([await readFile(join(root, "index.html"))], { type: "text/html;charset=utf-8" })
  files.set("/", index)
  files.set("/index.html", index)
  for (const entry of await readdir(assets, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[\w.-]+\.(?:js|css)$/.test(entry.name)) continue
    const type = entry.name.endsWith(".js") ? "text/javascript" : "text/css"
    files.set("/assets/" + entry.name, new Blob([await readFile(join(assets, entry.name))], { type }))
  }
  return files
}

const files = await loadSite()

/** Keep the unauthenticated Workflow on its published loopback origin, including API reads. */
function handle(request: Request, path: string) {
  const headers = request.headers
  const source = headers.get("origin")
  const site = headers.get("sec-fetch-site")
  if (
    headers.get("host") !== host ||
    headers.has("upgrade") ||
    (source !== null && source !== origin) ||
    (request.method === "POST" && source !== origin) ||
    (site !== null && site !== "same-origin" && site !== "none")
  )
    return new Response(null, { status: 403 })
  if (path === "/health" || path.startsWith("/api/efp/")) return
  const file = files.get(path)
  if (!file) return new Response(null, { status: 404 })
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } })
  return new Response(file, {
    headers: {
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    },
  })
}

const access = await containerAccess("workflow", readWorkflowAccess)
// In operator mode only the container's trusted layout and command list come from the environment.
const configured = access && {
  repoRoot: process.env.EFP_WORKFLOW_REPO,
  gitBaseBranch: "develop",
  githubPr: { repository: process.env.EFP_WORKFLOW_GITHUB_REPO ?? "" },
  codeVerificationCommandsJson: process.env.EFP_WORKFLOW_TEST_COMMANDS_JSON,
  routingProfilePath: process.env.EFP_ROUTING_PROFILE_PATH,
  webOrigin: origin,
  dbPath: process.env.EFP_WORKFLOW_DB,
  ...access,
}
const server = startWorkflowServer(port, process.env.EFP_REVISION, configured, {
  hostname: process.platform === "linux" && existsSync("/.dockerenv") ? "0.0.0.0" : "127.0.0.1",
  handle,
})

// The adapters already hold the configured credentials. Git and verification subprocesses must not inherit them.
for (const name of Object.keys(process.env)) {
  if (
    /^(?:AI_API_KEY|EFP_(?:DEVELOPER_AI_API_KEY|REVIEWER_AI_API_KEY|LANGFUSE_(?:PUBLIC|SECRET)_KEY|WORKFLOW_OPENCODE_PASSWORD))$/i.test(
      name,
    )
  )
    delete process.env[name]
}
console.info("EFP Workflow", origin)

/** Stop HTTP admission before disposing the Effect scopes and SQLite connection. */
async function shutdown() {
  process.off("SIGTERM", shutdown)
  process.off("SIGINT", shutdown)
  await server.stop(true)
}

process.once("SIGTERM", shutdown)
process.once("SIGINT", shutdown)
