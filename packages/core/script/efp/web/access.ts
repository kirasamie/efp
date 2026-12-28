import { randomBytes, timingSafeEqual } from "node:crypto"

const random = () => randomBytes(24).toString("base64url")
const ttl = 12 * 60 * 60
type Session = { cookie: string; expires: number }
const equal = (actual: string, expected: string) =>
  Buffer.byteLength(actual) === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected))

/** One code pairs one tab. A cookie alone cannot authorize a different service on the same host. */
export function createWebAccess(origin: URL) {
  const secure = origin.protocol === "https:"
  const sessions = new Map<string, Session>()
  let pairing: { code: string; expires: number; attempts: number } | undefined
  function key(proof: string) {
    return (secure ? "__Host-" : "") + "efp-web-" + proof.slice(0, 12)
  }

  return {
    issue() {
      const code = random()
      pairing = { code, expires: Date.now() + 300_000, attempts: 8 }
      return code
    },
    permits(request: Request) {
      const headers = request.headers
      if (headers.get("host") !== origin.host || headers.has("upgrade")) return false
      if (secure && headers.get("x-forwarded-proto") !== "https") return false
      const site = headers.get("sec-fetch-site")
      const from = headers.get("origin")
      if (from && from !== origin.origin) return false
      // The public landing page may be reached from another EFP host. Pairing never crosses origins.
      if (secure && request.method === "GET" && headers.get("sec-fetch-mode") === "navigate" &&
          headers.get("sec-fetch-dest") === "document" && !headers.has("authorization") && !headers.has("x-efp-session")) {
        const url = new URL(request.url)
        if (url.pathname === "/" && !url.search) return true
      }
      if (request.method === "GET" || request.method === "HEAD")
        return !site || site === "same-origin" || site === "none"
      return from === origin.origin && (!site || site === "same-origin")
    },
    pair(request: Request) {
      if (
        request.method !== "POST" ||
        request.body ||
        !pairing ||
        pairing.expires <= Date.now() ||
        pairing.attempts <= 0
      )
        return new Response(null, { status: 403 })
      pairing.attempts--
      if (!equal(request.headers.get("authorization") ?? "", "Bearer " + pairing.code))
        return new Response(null, { status: 403 })
      for (const [proof, session] of sessions) if (session.expires <= Date.now()) sessions.delete(proof)
      if (sessions.size >= 16) return new Response(null, { status: 429 })

      pairing = undefined
      const proof = random()
      const cookie = random()
      sessions.set(proof, { cookie, expires: Date.now() + ttl * 1000 })
      const attributes = "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + ttl + (secure ? "; Secure" : "")
      return Response.json({ proof }, { headers: { "set-cookie": key(proof) + "=" + cookie + attributes } })
    },
    authorize(request: Request) {
      const proof = request.headers.get("x-efp-session") ?? ""
      const session = sessions.get(proof)
      if (!session || session.expires <= Date.now()) return
      const prefix = key(proof) + "="
      const value = request.headers
        .get("cookie")
        ?.split(/;\s*/)
        .find((item) => item.startsWith(prefix))
      if (value && equal(value.slice(prefix.length), session.cookie)) return session.expires
    },
  }
}
