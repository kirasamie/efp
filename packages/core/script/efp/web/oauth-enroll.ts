import { randomBytes, randomInt } from "node:crypto"
import { createOAuth } from "./oauth"
import { identityClient, type Service } from "./oauth-identity"
import { localOrigin } from "./oauth-store"

/** A short-lived loopback listener with no workspace, pairing, CLI or existing credentials. */
export function enroll(id: Service, client: string, secret: string) {
  const origin = new URL(localOrigin)
  const tab = randomBytes(32).toString("hex")
  const nonce = randomBytes(24).toString("base64")
  const code = String(randomInt(10000000, 100000000))
  const complete = Promise.withResolvers<string>()
  const expires = Date.now() + 300_000
  const timeout = new AbortController()
  let subject: string | undefined
  let started = false
  const provider = identityClient(
    origin,
    id,
    client,
    secret,
    (value) => {
      subject = value
      return true
    },
    true,
  )

  function page(content: string) {
    return new Response(
      `<!doctype html><html lang="ru"><meta charset="utf-8"><title>EFP · ${id}</title>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <style nonce="${nonce}">body{font:18px/1.6 system-ui;max-width:35rem;margin:10vh auto;padding:24px;color:#213040}strong{font:600 36px monospace;letter-spacing:3px}</style>
      <h1>EFP · ${id === "github" ? "GitHub" : "Google"}</h1>
      <script nonce="${nonce}">const key=location.hash.slice(1);history.replaceState(null,"","/")</script>
      ${content}</html>`,
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        },
      },
    )
  }

  const oauth = createOAuth(
    origin,
    (proof) => {
      if (!subject || proof !== tab || Date.now() >= expires) return new Response(null, { status: 403 })
      complete.resolve(subject)
      return page(`<p>Если вы выбрали свой аккаунт, введите код в окне настройки EFP на этом компьютере.</p>
      <strong>${code}</strong><p>Если вы не начинали привязку, закройте вкладку. Никому не передавайте код.</p>`)
    },
    undefined,
    [provider],
    () => complete.reject(new Error("Authorization failed")),
  )

  const base = "/efp/oauth/" + id
  const server = Bun.serve({
    hostname: origin.hostname,
    port: Number(origin.port),
    development: false,
    reusePort: false,
    maxRequestBodySize: 1024,
    idleTimeout: 25,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.headers.get("host") !== origin.host || request.headers.has("upgrade"))
        return new Response(null, { status: 403 })
      if (request.method === "GET" && url.pathname === "/" && !url.search && !started)
        return page(`<p id="status">Открываем страницу входа…</p>
          <script nonce="${nonce}">
            fetch("${base}/start",{method:"POST",headers:{accept:"application/json","x-efp-tab":key},redirect:"error",mode:"same-origin"})
              .then(r=>r.json()).then(data=>location.replace(data.url))
              .catch(()=>document.getElementById("status").textContent="Откройте свежую ссылку из окна настройки EFP.")
          </script>`)
      if (url.pathname === base + "/start" && !started && request.headers.get("x-efp-tab") === tab) {
        const response = await oauth.handle(request)
        if (response.ok) started = true
        return response
      }
      if (started && url.pathname === base + "/callback") return oauth.handle(request)
      return new Response(null, { status: 404 })
    },
    error: () => new Response(null, { status: 500 }),
  })
  const timer = setTimeout(() => {
    timeout.abort()
    complete.reject(new Error("Expired"))
    oauth.cancel()
    void server.stop(true)
  }, 300_000)
  return {
    link: localOrigin + "/#" + tab,
    verified: complete.promise.finally(() => {
      void server.stop(false)
    }),
    signal: timeout.signal,
    confirm: (value: string) => !timeout.signal.aborted && Date.now() < expires && value === code,
    async close() {
      clearTimeout(timer)
      oauth.cancel()
      await server.stop(true)
    },
  }
}
