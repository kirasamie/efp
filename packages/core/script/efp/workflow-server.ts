import { Schema } from "effect"
import { evaluateRegression } from "./regression"

export function startWorkflowServer(port = 4318, deployedRevision = process.env.EFP_REVISION) {
  if (deployedRevision !== undefined && !/^[a-f0-9]{40}$/.test(deployedRevision)) throw new Error("Invalid EFP_REVISION")
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 128 * 1024,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === "GET" && path === "/health") return Response.json({ service: "efp-workflow", status: "ok", revision: deployedRevision ?? null })
      if (path !== "/regression/evaluate") return new Response(null, { status: 404 })
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })
      try {
        const { revision, report } = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.String, report: Schema.Unknown }))(await req.json())
        if (!deployedRevision) return Response.json({ error: "Instance revision is not configured" }, { status: 503 })
        if (revision !== deployedRevision) return Response.json({ verdict: "revision-mismatch" }, { status: 409 })
        const verdict = evaluateRegression(deployedRevision, report, ["api", "client", "recovery"])
        return Response.json({ verdict })
      } catch {
        return Response.json({ error: "Invalid regression input" }, { status: 400 })
      }
    },
  })
}
if (import.meta.main) {
  const port = Number(process.env.EFP_WORKFLOW_PORT ?? 4318)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid EFP_WORKFLOW_PORT")
  console.log("EFP workflow:", startWorkflowServer(port).url.href)
}
