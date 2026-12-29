import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import { loginOptions, signIn } from "./efp-web-login"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { webOrigin } from "./efp-web-origin"
import type { WebSession } from "./efp-web-client"
import "./efp-web.css"

const failureLabels = { pair: "efp.web.retry", changed: "efp.web.changed", offline: "efp.web.offline" } as const

/** Never reveal prior draft text before the paired owner has explicitly chosen the destination. */
export function WebDraftChoice(props: {
  target: WebSession
  busy: boolean
  failed: boolean
  unavailable: boolean
  choose: (confirm: boolean) => void
}) {
  const language = useLanguage()
  return (
    <main class="efp-web-pair" aria-busy={props.busy}>
      <section class="efp-web-panel" aria-labelledby="efp-drafts-heading">
        <h1 id="efp-drafts-heading">{language.t("efp.web.drafts.title")}</h1>
        <bdi class="efp-web-origin">{props.target.origin}</bdi>
        <div class="efp-web-origin"><bdi>{props.target.directory}</bdi></div>
        <div>{language.t("efp.web.history.id")} · <code dir="ltr">{props.target.history?.id.slice(0, 12)}</code></div>
        <p>{language.t(props.unavailable ? "efp.web.drafts.lookupFailed" : "efp.web.drafts.explain")}</p>
        <p>{language.t("efp.web.drafts.separateHint")}</p>
        <Show when={props.failed}>
          <p role="alert" class="efp-web-error">{language.t("efp.web.drafts.failed")}</p>
        </Show>
        <div class="efp-web-login">
          <Button size="large" variant="neutral" disabled={props.busy} onClick={() => props.choose(false)}>
            {language.t("efp.web.drafts.separate")}
          </Button>
          <Button size="large" variant="outline" disabled={props.busy} onClick={() => props.choose(true)}>
            <Show when={props.unavailable} fallback={language.t(props.busy ? "efp.web.drafts.copying" : "efp.web.drafts.copy")}>
              {language.t(props.busy ? "efp.web.drafts.searching" : "efp.web.drafts.retry")}
            </Show>
          </Button>
        </div>
      </section>
    </main>
  )
}

/** Pair a single tab without putting any credential in history, links or browser storage shared by other tabs. */
export function WebPairing(props: {
  reconnect: boolean
  busy: boolean
  failure?: "pair" | "changed" | "offline"
  submit: (code: string) => void
}) {
  const language = useLanguage()
  const [form, set] = createStore({ code: "", address: "", invalid: false })
  const [login, setLogin] = createSignal<Awaited<ReturnType<typeof loginOptions>>>()
  const [pending, setPending] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const controller = new AbortController()
  // The isolated Desktop window forbids navigating to external identity providers.
  const embedded = /\bElectron\//.test(navigator.userAgent)
  onMount(
    () =>
      void loginOptions(controller.signal)
        .then(setLogin)
        .catch(() => setFailed(true)),
  )
  onCleanup(() => controller.abort())

  async function visitProvider(id: "github" | "google") {
    if (pending() || props.busy || (props.reconnect && !window.confirm(language.t("efp.web.redirect")))) return
    setPending(true)
    setFailed(false)
    try {
      await signIn(id, controller.signal)
    } catch {
      setFailed(true)
      setPending(false)
    }
  }

  function visit() {
    const target = webOrigin(form.address.trim())

    if (!target?.startsWith("https://")) return set("invalid", true)
    set("code", "")
    window.location.assign(target)
  }

  return (
    <main class="efp-web-pair" aria-busy={props.busy}>
      <section class="efp-web-panel" aria-labelledby="efp-pair-heading">
        <header class="flex items-center justify-between gap-4">
          <div class="flex items-center gap-2 font-semibold">
            <span class="efp-web-mark" aria-hidden="true">
              E
            </span>
            EFP Web
          </div>
          <span class="efp-web-status">
            {language.t(location.protocol === "https:" ? "efp.web.remote" : "efp.web.local")}
          </span>
        </header>
        <h1 id="efp-pair-heading">{language.t(props.reconnect ? "efp.web.expired" : "efp.web.pair")}</h1>
        <bdi class="efp-web-origin">{location.origin}</bdi>
        <Show when={!embedded && login()?.providers.length}>
          <p>{language.t("efp.web.owner")}</p>
          <div class="efp-web-login">
            <For each={login()?.providers}>
              {(id) => (
                <Button
                  variant="outline"
                  size="large"
                  disabled={pending() || props.busy}
                  onClick={() => void visitProvider(id)}
                >
                  {language.t(id === "github" ? "efp.web.github" : "efp.web.google")}
                </Button>
              )}
            </For>
          </div>
        </Show>
        <Show when={failed()}>
          <p role="alert">{language.t("efp.web.offline")}</p>
        </Show>
        <Show when={login()?.pairing !== false}>
          <p>{language.t("efp.web.hint")}</p>
          <form
            onSubmit={(event) => {
              event.preventDefault()

              if (!props.busy && form.code.trim()) {
                props.submit(form.code.trim())
                set("code", "")
              }
            }}
          >
            <TextField
              label={language.t("efp.web.code")}
              type="password"
              autocomplete="one-time-code"
              autocapitalize="off"
              spellcheck={false}
              maxlength={64}
              required
              value={form.code}
              onChange={(code) => set("code", code)}
            />
            <Show when={props.failure}>
              {(reason) => (
                <div class="efp-web-error" role="alert">
                  {language.t(failureLabels[reason()])}
                </div>
              )}
            </Show>
            <Button
              size="large"
              variant="contrast"
              type="submit"
              disabled={pending() || props.busy || !form.code.trim()}
            >
              {language.t(props.busy ? "common.loading" : "efp.web.open")}
            </Button>
          </form>
        </Show>
        <Show when={!props.reconnect && !embedded}>
          <details>
            <summary>{language.t("efp.web.change")}</summary>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                visit()
              }}
            >
              <TextField
                label={language.t("efp.web.address")}
                type="url"
                required
                placeholder="https://efp.example.org"
                value={form.address}
                onChange={(address) => set({ address, invalid: false })}
              />
              <Show when={form.invalid}>
                <div role="alert" class="efp-web-error">
                  {language.t("efp.web.invalid")}
                </div>
              </Show>
              <Button variant="neutral" type="submit" disabled={!form.address.trim()}>
                {language.t("efp.web.visit")}
              </Button>
            </form>
          </details>
        </Show>
      </section>
    </main>
  )
}
