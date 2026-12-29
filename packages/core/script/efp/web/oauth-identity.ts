import { Context, Effect, Layer, Redacted, Schema } from "effect"

/** The exchange never returns a token or user record to the gateway. */
export type OAuthClient = {
  readonly id: string
  readonly callback: string
  readonly authorize: (query: URLSearchParams, nonce: string) => URL
  readonly owner: (input: Exchange, signal: AbortSignal) => Promise<boolean>
}

type Exchange = { code: string; verifier: string; nonce: string }
type Failure = { status: 403 | 429 | 502 | 504 }

/** External failures only carry a status. Neither upstream bodies nor credentials enter an Effect error. */
export class OAuthIdentity extends Context.Service<
  OAuthIdentity,
  {
    readonly verify: (client: OAuthClient, input: Exchange) => Effect.Effect<boolean, Failure>
  }
>()("EFP/Web/OAuthIdentity") {}

/** A single exchange deadline covers token, identity and signature verification. Never retry a consumed code. */
export const liveIdentity = Layer.succeed(OAuthIdentity, {
  verify: (client, input) =>
    Effect.tryPromise({
      try: async (interrupt) => {
        const signal = AbortSignal.any([interrupt, AbortSignal.timeout(15_000)])
        const match = await client.owner(input, signal)
        signal.throwIfAborted()
        return match
      },
      catch: (reason): Failure => {
        if (reason === 429 || reason === 403) return { status: reason }
        if (reason instanceof Error && reason.name === "TimeoutError") return { status: 504 }
        return { status: 502 }
      },
    }),
})

const visible = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,8192}$/))
const readToken = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      access_token: visible,
      error: Schema.optional(Schema.Never),
      token_type: Schema.String.check(Schema.isPattern(/^bearer$/i)),
      id_token: Schema.optional(visible),
    }),
  ),
)
const readGitHub = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
)

/** Limit decompressed bytes, reject redirects and keep all HTTP responses out of diagnostics. */
async function json(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, redirect: "error", credentials: "omit" })
  const reader = response.body?.getReader()
  if (response.status !== 200 || !reader) {
    await reader?.cancel().catch(() => undefined)
    if (response.status === 429) throw 429
    if ([400, 401, 403].includes(response.status)) throw 403
    throw new Error()
  }
  const bytes = new Uint8Array(64 * 1024)
  let length = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))
      if (length + part.value.byteLength > bytes.length) throw new Error()
      bytes.set(part.value, length)
      length += part.value.byteLength
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

const github = {
  id: "github",
  authorization: "https://github.com/login/oauth/authorize",
  token: "https://github.com/login/oauth/access_token",
  scope: "",
  owner: /^[1-9]\d{0,15}$/,
  async identify(token: ReturnType<typeof readToken>, signal: AbortSignal) {
    const body = await json("https://api.github.com/user", {
      signal,
      headers: {
        authorization: "Bearer " + token.access_token,
        accept: "application/vnd.github+json",
        "user-agent": "EFP-Web",
      },
    })
    return String(readGitHub(body).id)
  },
}

const google = {
  id: "google",
  authorization: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  scope: "openid",
  owner: /^[\x21-\x7e]{1,255}$/,
  async identify(token: ReturnType<typeof readToken>, signal: AbortSignal, client: string, nonce: string) {
    if (!token.id_token) throw 403
    const { jwtVerify, createRemoteJWKSet } = await import("jose")
    const keys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"), { timeoutDuration: 5000 })
    const { payload } = await jwtVerify(token.id_token, keys, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: client,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat", "nonce"],
      maxTokenAge: 300,
    })
    if (payload.nonce !== nonce || payload.aud !== client || (payload.azp !== undefined && payload.azp !== client))
      throw 403
    // The verified ID token already identifies the account. No profile or email access is needed.
    signal.throwIfAborted()
    if (typeof payload.sub !== "string") throw 403
    return payload.sub
  },
}

const services = { github, google }
export type Service = keyof typeof services
export type Registration = { client: string; secret: string; owner: string }

function validOwner(id: Service, value: string) {
  return services[id].owner.test(value) && (id !== "github" || Number.isSafeInteger(Number(value)))
}

/** Shared token and identity verification. Only the separate enrollment process can choose a new owner. */
export function identityClient(
  origin: URL,
  id: Service,
  client: string,
  secret: string,
  accept: (subject: string) => boolean,
  selectAccount = false,
): OAuthClient {
  const provider = services[id]
  if (!/^[a-zA-Z0-9._-]{1,512}$/.test(client) || !/^[\x21-\x7e]{1,2048}$/.test(secret))
    throw new Error("Invalid Web OAuth client for " + id + ".")
  const credential = Redacted.make(secret)
  const callback = origin.origin + "/efp/oauth/" + provider.id + "/callback"
  return {
    id: provider.id,
    callback,
    authorize(query, nonce) {
      const url = new URL(provider.authorization)
      query.set("client_id", client)
      query.set("redirect_uri", callback)
      query.set("scope", provider.scope)
      if (selectAccount) query.set("prompt", "select_account")
      if (provider === google) query.set("nonce", nonce)
      url.search = query.toString()
      return url
    },
    async owner(input, signal) {
      const token = readToken(
        await json(provider.token, {
          method: "POST",
          headers: { accept: "application/json" },
          signal,
          body: new URLSearchParams({
            client_id: client,
            client_secret: Redacted.value(credential),
            redirect_uri: callback,
            code: input.code,
            code_verifier: input.verifier,
            grant_type: "authorization_code",
          }),
        }),
      )
      const sub = await provider.identify(token, signal, client, input.nonce)
      return validOwner(id, sub) && accept(sub)
    },
  }
}

/** Explicit settings take precedence as a unit. Never fill gaps from another registration. */
export function oauthClients(
  origin: URL,
  saved: Partial<Record<Service, Registration>> = {},
  environment: Readonly<Record<string, string | undefined>> = process.env,
): OAuthClient[] {
  return (["github", "google"] as const).flatMap((id) => {
    const prefix = "EFP_" + id.toUpperCase()
    const client = environment[prefix + "_CLIENT_ID"]
    const secret = environment[prefix + "_CLIENT_SECRET"]
    const owner = environment[prefix + "_OWNER_ID"]
    const entry =
      client === undefined && secret === undefined && owner === undefined ? saved[id] : { client, secret, owner }
    if (!entry) return []
    if (!entry.client || !entry.secret || !entry.owner || !validOwner(id, entry.owner))
      throw new Error("Invalid Web OAuth configuration for " + prefix + ". Set CLIENT_ID, CLIENT_SECRET and OWNER_ID.")
    const expected = entry.owner
    return [identityClient(origin, id, entry.client, entry.secret, (subject) => subject === expected)]
  })
}
