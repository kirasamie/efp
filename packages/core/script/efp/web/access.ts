import { randomBytes, timingSafeEqual } from "node:crypto"

const random = () => randomBytes(24).toString("base64url")
const ttl = 12 * 60 * 60
type Session = { cookie: string; expires: number; lease: AbortController }
const equal = (actual: string, expected: string) =>
  Buffer.byteLength(actual) === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected))

/** One code pairs one tab. A cookie alone cannot authorize a different service on the same host. */
export function createWebAccess(origin: URL) {
  const secure = origin.protocol === "https:"
  const sessions = new Map<string, Session>()
  const tickets = new Map<string, { expires: number; tab: string }>()
  const ticketKey = (tab: string) =>
    (secure ? "__Host-" : "") + "efp-claim-" + (origin.port || "default") + "-" + tab.slice(0, 12)
  const attributes = "; Path=/; HttpOnly; SameSite=Strict" + (secure ? "; Secure" : "")
  let desktop: { code: string; expires: number } | undefined
  let pairing: { code: string; expires: number; attempts: number } | undefined
  function key(proof: string) {
    return (secure ? "__Host-" : "") + "efp-web-" + proof.slice(0, 12)
  }

  function revoke(proof: string) {
    sessions.get(proof)?.lease.abort()
    sessions.delete(proof)
  }

  function create() {
    for (const [proof, session] of sessions) if (session.expires <= Date.now()) revoke(proof)
    if (sessions.size >= 16) return new Response(null, { status: 429 })
    const proof = random()
    const cookie = random()
    sessions.set(proof, { cookie, expires: Date.now() + ttl * 1000, lease: new AbortController() })
    return Response.json(
      { proof },
      { headers: { "set-cookie": key(proof) + "=" + cookie + attributes + "; Max-Age=" + ttl } },
    )
  }

  /** Redirect without exposing the proof, code or upstream access token in a URL. */
  function grant(tab: string) {
    for (const [ticket, claim] of tickets) if (claim.expires <= Date.now()) tickets.delete(ticket)
    if (tickets.size >= 16) return new Response(null, { status: 429 })
    const ticket = random()
    tickets.set(ticket, { expires: Date.now() + 60_000, tab })
    return new Response(null, {
      status: 303,
      headers: { location: "/", "set-cookie": ticketKey(tab) + "=" + ticket + attributes + "; Max-Age=60" },
    })
  }

  return {
    grant,
    desktopCode() {
      desktop = { code: random(), expires: Date.now() + 60_000 }
      return desktop.code
    },
    desktop(request: Request) {
      if (
        !desktop ||
        request.method !== "GET" ||
        desktop.expires <= Date.now() ||
        !equal(request.headers.get("x-efp-desktop") ?? "", desktop.code)
      )
        return new Response(null, { status: 403 })
      desktop = undefined
      return grant("desktop")
    },
    claim(request: Request) {
      const tab = request.headers.get("x-efp-tab") ?? "desktop"
      const key = ticketKey(tab)
      const values = request.headers
        .get("cookie")
        ?.split(/;\s*/)
        .filter((value) => value.startsWith(key + "="))
      if (request.method !== "POST" || request.body || values?.length !== 1) return new Response(null, { status: 403 })
      const ticket = values[0].slice(key.length + 1)
      const claim = tickets.get(ticket)
      if (!claim || !equal(tab, claim.tab)) return new Response(null, { status: 403 })
      tickets.delete(ticket)
      if (claim.expires <= Date.now()) return new Response(null, { status: 403 })
      const response = create()
      response.headers.append("set-cookie", key + "=" + attributes + "; Max-Age=0")
      return response
    },
    logout(request: Request) {
      const proof = request.headers.get("x-efp-session") ?? ""
      revoke(proof)
      return new Response(null, {
        status: 204,
        headers: { "set-cookie": key(proof) + "=" + attributes + "; Max-Age=0" },
      })
    },
    revokeAll() {
      pairing = undefined
      desktop = undefined
      tickets.clear()
      for (const id of sessions.keys()) revoke(id)
    },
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
      if (
        request.method === "GET" &&
        headers.get("sec-fetch-mode") === "navigate" &&
        headers.get("sec-fetch-dest") === "document" &&
        !headers.has("authorization") &&
        !headers.has("x-efp-session")
      ) {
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
      const result = create()
      if (!result.ok) return result
      pairing = undefined
      return result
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
      if (value && equal(value.slice(prefix.length), session.cookie)) return session
    },
  }
}
