import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { Effect } from "effect"
import { webOrigin } from "../../../../app/src/runtime/platform/efp-web-origin"
import { liveIdentity, oauthClients, OAuthIdentity, type OAuthClient } from "./oauth-identity"

const random = () => randomBytes(32).toString("base64url")
const lifetime = 300
type Attempt = {
  tab: string
  client: OAuthClient
  expires: number
  binding: string
  verifier: string
  nonce: string
}

function failure(status: number) {
  return new Response("EFP sign-in failed. Return to EFP and start again.", {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  })
}

/** Only accept one exact cookie value, even if a sibling service has set a shadow cookie. */
function bound(request: Request, name: string, value: string) {
  const values = request.headers
    .get("cookie")
    ?.split(/;\s*/)
    .filter((entry) => entry.startsWith(name + "="))
  if (values?.length !== 1) return false
  const actual = Buffer.from(values[0].slice(name.length + 1))
  return actual.length === value.length && timingSafeEqual(actual, Buffer.from(value))
}

/** Creates one owner-only OAuth gateway. The callback grants a local handoff, never the upstream tokens. */
export function createOAuth(
  origin: URL,
  grant: (tab: string) => Response,
  identity = liveIdentity,
  clients = oauthClients(origin),
  onDenied?: () => void,
) {
  const secure = origin.protocol === "https:"
  if (!webOrigin(origin.href)) throw new Error("Invalid Web OAuth origin.")
  const pending = new Map<string, Attempt>()
  let generation = 0
  const attributes = "; Path=/; HttpOnly; SameSite=Lax" + (secure ? "; Secure" : "")
  const cookie = (state: string) => (secure ? "__Host-" : "") + "efp-login-" + state.slice(0, 16)

  function start(request: Request, client: OAuthClient) {
    const site = request.headers.get("sec-fetch-site")
    const tab = request.headers.get("x-efp-tab") ?? ""
    if (
      !/^[a-f0-9]{64}$/.test(tab) ||
      request.method !== "POST" ||
      request.body ||
      request.headers.get("origin") !== origin.origin ||
      request.headers.get("accept") !== "application/json" ||
      (site && site !== "same-origin")
    )
      return failure(403)
    for (const [id, attempt] of pending) if (attempt.expires <= Date.now()) pending.delete(id)
    if (pending.size >= 16) return failure(429)
    const state = random()
    const binding = random()
    const verifier = random()
    const nonce = random()
    const url = client.authorize(
      new URLSearchParams({
        response_type: "code",
        state,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      }),
      nonce,
    )
    pending.set(state, { client, tab, binding, nonce, verifier, expires: Date.now() + lifetime * 1000 })
    return Response.json(
      { url: url.href },
      {
        headers: {
          "cache-control": "no-store",
          "set-cookie": cookie(state) + "=" + binding + attributes + "; Max-Age=" + lifetime,
        },
      },
    )
  }

  async function callback(request: Request, client: OAuthClient, query: URLSearchParams) {
    const mode = request.headers.get("sec-fetch-mode")
    const dest = request.headers.get("sec-fetch-dest")
    if (request.method !== "GET" || (mode && mode !== "navigate") || (dest && dest !== "document")) return failure(403)
    const [state, extra] = query.getAll("state")
    const attempt = pending.get(state)
    if (!attempt || extra !== undefined || attempt.client !== client || !bound(request, cookie(state), attempt.binding))
      return failure(403)
    // Burn the attempt before the first await to prevent two concurrent exchanges.
    pending.delete(state)
    // An unrelated request must never terminate a pending console enrollment.
    const denied = (status: number) => {
      onDenied?.()
      return failure(status)
    }
    const [code, duplicate] = query.getAll("code")
    if (
      Date.now() >= attempt.expires ||
      query.has("error") ||
      duplicate !== undefined ||
      !code ||
      !/^[\x21-\x7e]{1,4096}$/.test(code)
    )
      return denied(403)
    const started = generation
    const check = OAuthIdentity.use((service) =>
      service.verify(client, {
        code,
        verifier: attempt.verifier,
        nonce: attempt.nonce,
      }),
    ).pipe(
      Effect.provide(identity),
      Effect.match({ onFailure: (error) => error.status, onSuccess: (owner) => (owner ? 200 : 403) }),
    )
    const status = await Effect.runPromise(check, { signal: request.signal }).catch(() => 503)
    if (status !== 200) return denied(status)
    if (request.signal.aborted || started !== generation || Date.now() >= attempt.expires) return denied(403)
    const response = grant(attempt.tab)
    response.headers.append("set-cookie", cookie(state) + "=" + attributes + "; Max-Age=0")
    response.headers.set("cache-control", "no-store")
    response.headers.set("referrer-policy", "no-referrer")
    return response
  }

  return {
    providers: clients.map((client) => client.id),
    cancel() {
      pending.clear()
      generation++
    },
    /** Handle both routes before the gateway's same-site filter, validating the public origin here. */
    async handle(request: Request): Promise<Response> {
      const headers = request.headers
      if (
        headers.get("host") !== origin.host ||
        headers.has("upgrade") ||
        headers.has("authorization") ||
        headers.has("x-efp-session") ||
        (secure && headers.get("x-forwarded-proto") !== "https")
      )
        return failure(403)
      const url = new URL(request.url)
      for (const client of clients) {
        const path = "/efp/oauth/" + client.id
        if (url.pathname === path + "/start" && !url.search) return start(request, client)
        if (url.pathname === path + "/callback") return callback(request, client, url.searchParams)
      }
      return failure(404)
    },
  }
}
