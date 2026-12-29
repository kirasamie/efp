import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"

/** Disable the TCP listener until the local operator has supplied one complete, service-specific input. */
export async function containerAccess<A>(service: "web" | "workflow", decode: (body: string) => A, origin?: string) {
  const mode = process.env.EFP_OPERATOR_INPUT ?? "0"
  if (mode === "0") return
  const revision = process.env.EFP_REVISION
  if (
    mode !== "1" ||
    process.platform !== "linux" ||
    !existsSync("/.dockerenv") ||
    !revision ||
    !/^[a-f0-9]{40}$/.test(revision)
  )
    throw new Error("Invalid EFP operator mode.")

  const boot = randomUUID()
  const ready = Promise.withResolvers<A>()
  let accepting = true
  const server = Bun.serve({
    // Keep the abstract name occupied for the life of this process. No file, port or host mount.
    unix: "\0efp-access-" + service,
    development: false,
    maxRequestBodySize: 32768,
    async fetch(request, listener) {
      if (!accepting) return new Response(null, { status: 409 })
      const path = new URL(request.url).pathname
      if (request.method === "GET" && path === "/ready") return Response.json({ service, revision, boot, origin })
      if (
        request.method !== "POST" ||
        path !== "/input/" + boot ||
        request.headers.get("content-type") !== "application/json"
      )
        return new Response(null, { status: 403 })
      // Reserve before reading the body. An invalid document may be corrected without restarting.
      accepting = false
      try {
        listener.timeout(request, 5)
        const bytes = await request.arrayBuffer()
        const value = decode(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
        ready.resolve(value)
        return new Response(null, { status: 204 })
      } catch {
        accepting = true
        return new Response(null, { status: 422 })
      }
    },
    error: () => new Response(null, { status: 400 }),
  })
  console.info("EFP", service, "is waiting for local operator input")
  const value = await ready.promise
  server.unref()
  return value
}
