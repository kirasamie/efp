import { Schema } from "effect"

const Login = Schema.Struct({
  providers: Schema.Array(Schema.Literals(["github", "google"])),
  pairing: Schema.Boolean,
})
const decodeLogin = Schema.decodeUnknownPromise(Login)
export const handoffKey = "efp.web.oauth.v1"
const decodeDestination = Schema.decodeUnknownPromise(Schema.Struct({ url: Schema.String }))
const destinations = {
  github: "https://github.com/login/oauth/authorize",
  google: "https://accounts.google.com/o/oauth2/v2/auth",
}

/** Ask this gateway for public login options only. Old gateways retain the original pairing form. */
export async function loginOptions(signal: AbortSignal) {
  const response = await fetch("/efp/login", {
    redirect: "error",
    mode: "same-origin",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  })
  if (!response.ok) throw new Error("login")
  return decodeLogin(await response.json())
}

/** Start navigation only to a known authorization endpoint, never to a user-provided address. */
export async function signIn(provider: keyof typeof destinations, signal: AbortSignal) {
  const tab = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  )
  const response = await fetch("/efp/oauth/" + provider + "/start", {
    method: "POST",
    headers: { accept: "application/json", "x-efp-tab": tab },
    credentials: "same-origin",
    mode: "same-origin",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  })
  if (!response.ok) throw new Error("login")
  const destination = new URL((await decodeDestination(await response.json())).url)
  if (
    destination.username ||
    destination.password ||
    destination.hash ||
    destination.origin + destination.pathname !== destinations[provider]
  )
    throw new Error("login")
  signal.throwIfAborted()
  sessionStorage.setItem(handoffKey, tab)
  window.location.assign(destination.href)
}
