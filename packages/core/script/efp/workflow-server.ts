import { Global } from "@opencode/util/global"
import { Schema, type Layer } from "effect"
import type { ResearchRoles } from "./workflow/research-roles"
import { join } from "node:path"
import { evaluateRegression } from "./regression"
import type { GithubPrConfig } from "./workflow/github-pr-service"
import { readProviderObservationConfig, type ProviderObservationConfig } from "./workflow/provider-observation"
import {
  readProviderTextConfig,
  readProviderTextConnection,
  type providerTextLayer,
  type ProviderTextConfig,
  type ProviderTextConnection,
} from "./workflow/provider-text"
import { readDesktopTraceConfig, type DesktopTraceConfig } from "./workflow/desktop-trace-source"
import { startWorkflowRoutes } from "./workflow/start-http"
import { readManualModels } from "./workflow/code-provider"
import { readCodeConnections, type CodeConnections } from "./workflow/code-connections"
import type { ManualModels } from "./workflow/code-receipt"

const decodeRegression = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.String, report: Schema.Unknown }))

/** Owns the Workflow runtime. Only the container entry point supplies a site and its request guard. */
export function startWorkflowServer(
  port = 4318,
  deployedRevision = process.env.EFP_REVISION,
  options: {
    readonly repoRoot?: string
    readonly gitBaseBranch?: string
    readonly codeVerificationCommandsJson?: string
    readonly desktopTrace?: DesktopTraceConfig
    readonly webOrigin: string
    readonly dbPath?: string
    readonly providerConfig?: ProviderTextConfig
    readonly codeProvider?: ProviderTextConnection
    readonly codeConnections?: CodeConnections
    readonly manualModels?: ManualModels
    readonly providerOptions?: Parameters<typeof providerTextLayer>[1]
    readonly observationConfig?: ProviderObservationConfig
    readonly routingProfilePath?: string
    readonly researchFixture?: boolean
    readonly researchProvider?: ProviderTextConnection
    readonly researchRoles?: Layer.Layer<ResearchRoles>
    readonly githubPr?: GithubPrConfig
  } = {
    repoRoot: process.env.EFP_WORKFLOW_REPO,
    gitBaseBranch: "develop",
    codeVerificationCommandsJson: process.env.EFP_WORKFLOW_TEST_COMMANDS_JSON,
    desktopTrace: readDesktopTraceConfig(process.env),
    webOrigin: process.env.EFP_WORKFLOW_WEB_ORIGIN ?? "http://127.0.0.1:4176",
    dbPath: process.env.EFP_WORKFLOW_DB,
    providerConfig: readProviderTextConfig(process.env),
    codeProvider: readProviderTextConnection(process.env),
    codeConnections: readCodeConnections(process.env),
    manualModels: readManualModels(process.env.EFP_WORKSPACE_ROOT),
    observationConfig: readProviderObservationConfig(process.env),
    routingProfilePath: process.env.EFP_ROUTING_PROFILE_PATH,
    researchFixture: process.env.EFP_RESEARCH_FIXTURE === "1",
    researchProvider: process.env.EFP_RESEARCH_LIVE === "1" ? readProviderTextConnection(process.env) : undefined,
    githubPr: { repository: process.env.EFP_WORKFLOW_GITHUB_REPO ?? "" },
  },
  site?: {
    readonly hostname: "127.0.0.1" | "0.0.0.0"
    /** Return a response for UI or denied requests. Only permitted API requests fall through. */
    readonly handle: (request: Request, path: string) => Response | undefined
  },
) {
  if (deployedRevision !== undefined && !/^[a-f0-9]{40}$/.test(deployedRevision))
    throw new Error("Invalid EFP_REVISION")
  const routes = startWorkflowRoutes({
    ...options,
    dbPath: options.dbPath ?? join(Global.Path.data, "efp-workflow", "runs.sqlite"),
  })
  const server = Bun.serve({
    hostname: site?.hostname ?? "127.0.0.1",
    port,
    maxRequestBodySize: 128 * 1024,
    async fetch(req, server) {
      const path = new URL(req.url).pathname
      const local = site?.handle(req, path)
      if (local) return local
      if (req.method === "POST" && /^\/api\/efp\/runs\/[^/]+\/code-execution$/.test(path)) server.timeout(req, 120)
      if (req.method === "POST" && /^\/api\/efp\/runs\/[^/]+\/provider-attempts$/.test(path)) {
        // Give the 30-second provider deadline time to return a typed receipt.
        server.timeout(req, 40)
      }
      if (req.method === "POST" && /^\/api\/efp\/runs\/[^/]+\/github-pr$/.test(path)) {
        server.timeout(req, 35)
      }
      if (req.method === "POST" && /^\/api\/efp\/runs\/[^/]+\/research$/.test(path)) server.timeout(req, 40)
      if (req.method === "GET" && path === "/health") {
        return Response.json({ service: "efp-workflow", status: "ok", revision: deployedRevision ?? null })
      }

      const response = await routes.handle(req, path)
      if (response) return response

      if (path !== "/regression/evaluate") return new Response(null, { status: 404 })
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })
      try {
        const { revision, report } = decodeRegression(await req.json())
        if (!deployedRevision) return Response.json({ error: "Instance revision is not configured" }, { status: 503 })
        if (revision !== deployedRevision) return Response.json({ verdict: "revision-mismatch" }, { status: 409 })
        const verdict = evaluateRegression(deployedRevision, report, ["api", "client", "recovery"])
        return Response.json({ verdict })
      } catch {
        return Response.json({ error: "Invalid regression input" }, { status: 400 })
      }
    },
    error() {
      return Response.json({ code: "service-unavailable" }, { status: 503 })
    },
  })

  return {
    url: server.url,
    async stop(force?: boolean) {
      await server.stop(force)
      await routes.dispose()
    },
  }
}

if (import.meta.main) {
  const port = Number(process.env.EFP_WORKFLOW_PORT ?? 4318)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid EFP_WORKFLOW_PORT")
  const localServer = startWorkflowServer(port)
  // Server adapters retain redacted credentials. Never forward child-role keys to subprocesses.
  delete process.env.EFP_WORKFLOW_OPENCODE_PASSWORD
  delete process.env.EFP_DEVELOPER_AI_API_KEY
  delete process.env.EFP_REVIEWER_AI_API_KEY
  console.log("EFP workflow:", localServer.url.href)
}
