import { Schema } from "effect"
import { evaluateRegression } from "./regression"

export function startWorkflowServer(port = 4318) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 128 * 1024,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === "GET" && path === "/health") return Response.json({ service: "efp-workflow", status: "ok" })
      if (path !== "/regression/evaluate") return new Response(null, { status: 404 })
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })
      try {
        const { revision, report } = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.String, report: Schema.Unknown }))(await req.json())
        const verdict = evaluateRegression(revision, report, ["api", "client", "recovery"])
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
