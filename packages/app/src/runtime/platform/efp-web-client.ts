import { EfpWebHistory, EfpWebSpending } from "@opencode/schema/efp-web"
import { Context, Effect, Layer, Schema } from "effect"
import { createSignal } from "solid-js"
import type { Platform } from "./platform"
import { webOrigin } from "./efp-web-origin"
import { handoffKey } from "./efp-web-login"

const Session = Schema.Struct({
  origin: Schema.String,
  directory: Schema.String.check(Schema.isMinLength(1)),
  scope: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  history: Schema.optionalKey(EfpWebHistory),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  protocol: Schema.Literal(1),
  shared: Schema.optionalKey(Schema.Boolean),
  managed: Schema.optionalKey(Schema.Boolean),
})

const Version = Schema.Struct({ revision: Schema.String, protocol: Schema.Int })

const decodeVersion = Schema.decodeUnknownPromise(Version)
const decodeSpending = Schema.decodeUnknownPromise(EfpWebSpending, { onExcessProperty: "error" })

const Proof = Schema.Struct({ proof: Schema.String.check(Schema.isPattern(/^[\w-]{32}$/)) })

const decodeSession = Schema.decodeUnknownPromise(Session)

const decodeProof = Schema.decodeUnknownPromise(Proof)

const tabKey = "efp.web.pairing.v1"

/** Only the paired gateway supplies a workspace. Paths are never accepted from a browser URL. */
export type WebSession = typeof Session.Type

/** Never reattach open buffers to another profile or silently change the source of model credentials. */
function sameWorkspace(current: WebSession, next: WebSession) {
  return current.scope === next.scope && current.directory === next.directory &&
    current.history?.id === next.history?.id && current.history?.storage === next.history?.storage &&
    !!current.shared === !!next.shared && !!current.managed === !!next.managed
}

/** The UI can request pairing or read release metadata, without access to the private CLI credential. */
export class WebGateway extends Context.Service<
  WebGateway,
  {
    readonly connect: (code?: string) => Effect.Effect<WebSession, "pair" | "changed" | "offline">
    readonly version: Effect.Effect<typeof Version.Type, "offline">
  }
>()("EFP/WebGateway") {}

function readProof() {
  try {
    return sessionStorage.getItem(tabKey) ?? ""
  } catch {
    return ""
  }
}

function readHandoff() {
  try {
    return sessionStorage.getItem(handoffKey)
  } catch {
    return null
  }
}

/** Bind every SDK request, including the event stream and health probes, to this origin and paired tab. */
export function createWebLink(expired: () => void) {
  const origin = webOrigin(location.origin)
  const [writes, setWrites] = createSignal(0)
  const [editors, setEditors] = createSignal<ReadonlySet<() => { dirty: boolean; writing: boolean }>>(new Set())

  const track: NonNullable<Platform["efpWeb"]>["track"] = (check) => {
    setEditors((list) => new Set(list).add(check))

    return () =>
      setEditors((list) => {
        const next = new Set(list)
        next.delete(check)

        return next
      })
  }

  let proof = readProof()
  let paired: WebSession | undefined

  function forget() {
    proof = ""
    try {
      sessionStorage.removeItem(tabKey)
    } catch {
      /* Browser storage is optional. */
    }
  }

  const send = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const target = new URL(request.url)

    if (
      !origin ||
      target.origin !== origin ||
      !proof ||
      (!target.pathname.startsWith("/api/") &&
        !["/efp/version", "/efp/session", "/efp/logout", "/efp/spending"].includes(target.pathname))
    )
      throw new Error("Unpaired destination")
    const headers = new Headers(request.headers)
    headers.delete("authorization")
    headers.set("x-efp-session", proof)
    const pending = request.method !== "GET" && request.method !== "HEAD"

    if (pending) setWrites((n) => n + 1)

    try {
      const response = await fetch(request, {
        headers,
        credentials: "same-origin",
        mode: "same-origin",
        redirect: "error",
        cache: "no-store",
      })

      if (
        response.status === 401 &&
        response.headers.get("x-efp-auth") === "required" &&
        headers.get("x-efp-session") === proof &&
        paired
      ) {
        forget()
        expired()
      }

      return response
    } finally {
      if (pending) setWrites((n) => n - 1)
    }
  }

  const layer = Layer.succeed(WebGateway, {
    connect: (code) =>
      Effect.tryPromise({
        async try(signal) {
          if (!origin || !window.isSecureContext) throw new Error("offline")
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          let next = proof

          if (code !== undefined) {
            const result = await fetch("/efp/pair", {
              method: "POST",
              headers: { authorization: "Bearer " + code },
              mode: "same-origin",
              credentials: "same-origin",
              redirect: "error",
              signal: timeout,
            })

            if (!result.ok) throw new Error("pair")
            next = (await decodeProof(await result.json())).proof
          }

          if (!next) {
            const tab = readHandoff()
            const claim = await fetch("/efp/claim", {
              method: "POST",
              headers: tab ? { "x-efp-tab": tab } : {},
              credentials: "same-origin",
              mode: "same-origin",
              redirect: "error",
              signal: timeout,
            })
            if (!claim.ok) throw new Error("pair")
            if (tab) sessionStorage.removeItem(handoffKey)
            next = (await decodeProof(await claim.json())).proof
          }

          const response = await fetch("/efp/session", {
            signal: timeout,
            mode: "same-origin",
            credentials: "same-origin",
            redirect: "error",
            cache: "no-store",
            headers: { "x-efp-session": next },
          })

          if (response.status === 401) {
            forget()
            throw new Error("pair")
          }

          if (!response.ok) throw new Error("offline")
          const session = await decodeSession(await response.json())

          if (session.origin !== origin || (paired && !sameWorkspace(paired, session))) {
            forget()
            throw new Error("changed")
          }

          proof = next
          paired = session

          try {
            sessionStorage.setItem(tabKey, proof)
          } catch {
            // A storage-restricted browser pairs again after a reload.
          }

          return session
        },
        catch: (error) =>
          error instanceof Error && (error.message === "pair" || error.message === "changed")
            ? error.message
            : "offline",
      }),
    version: Effect.tryPromise({
      async try(signal) {
        const response = await send("/efp/version", { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) })

        if (!response.ok) throw new Error("offline")

        return decodeVersion(await response.json())
      },
      catch: () => "offline" as const,
    }),
  })

  return {
    layer,
    async spending(signal: AbortSignal) {
      const response = await send("/efp/spending", { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) })
      if (!response.ok) throw new Error("offline")
      return decodeSpending(await response.json())
    },
    async logout() {
      const result = await send("/efp/logout", { method: "POST", signal: AbortSignal.timeout(8_000) })
      if (!result.ok && result.status !== 401) throw new Error("offline")
      forget()
      location.replace("/")
    },
    track,
    fetch: Object.assign(send, { preconnect: () => {} }),
    activity() {
      const documents = Array.from(editors(), (read) => read())

      return { dirty: documents.some((d) => d.dirty), writing: writes() > 0 || documents.some((d) => d.writing) }
    },
  }
}
