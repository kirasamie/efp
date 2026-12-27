import { Button } from "@opencode/ui/button"
import { Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { isServerIncompatible } from "@/runtime/server/health-machine"
import type { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useWindowTabActivity } from "@/shell/layout/project-avatar-state"
import { webUpdateState } from "./efp-web-update"

type Candidate = { revision: string; protocol: number }

/** Only this window reloads. Activity, disconnection or a deferred update cancel automatic activation. */
export function WebUpdates(props: {
  server: ServerConnection.Key
  initial: Candidate
  activity: () => { dirty: boolean; writing: boolean }
  latest: () => Promise<Candidate | undefined>
  paired: boolean
}) {
  const language = useLanguage()
  const global = useGlobal()
  const tabs = useWindowTabActivity()
  const [candidate, setCandidate] = createSignal<Candidate>(props.initial)
  const [ui, set] = createStore({ offline: false, pending: false, deferred: "", typing: false })
  let lastActivity = Date.now()
  let disposed = false
  const revision = import.meta.env.VITE_EFP_WEB_REVISION ?? ""

  const state = createMemo(() =>
    webUpdateState(revision, candidate(), {
      ...props.activity(),
      busy: tabs().busy || tabs().waiting > 0,
      connected:
        props.paired &&
        !ui.offline &&
        !isServerIncompatible(global.servers.health[props.server]) &&
        global.serverCtx(props.server)?.sdk.connection.status() === "connected",
    }),
  )

  const deferred = () => ui.deferred === candidate().revision
  const visible = () => ["ready", "blocked", "incompatible"].includes(state())

  function composing() {
    return (
      !!document.querySelector('[role="dialog"], [role="alertdialog"]') ||
      Array.from(document.querySelectorAll('[data-component="composer-editor"]')).some(
        (node) => !!node.textContent?.trim() || !!node.querySelector("[data-mention]"),
      )
    )
  }

  function activity() {
    lastActivity = Date.now()

    if (visible()) set("typing", composing())
  }

  function apply(automatic: boolean) {
    if (disposed || document.hidden || !navigator.onLine || state() !== "ready" || composing()) return

    if (automatic && (deferred() || Date.now() - lastActivity < 60_000)) return
    window.location.reload()
  }

  async function check(manual = false) {
    if (!props.paired || document.hidden || ui.pending || disposed) return

    if (!navigator.onLine) return set("offline", true)
    set("pending", true)

    try {
      const next = await props.latest()

      if (disposed) return
      set({ offline: !next, typing: composing() })

      if (!next) return
      const changed = candidate().revision !== next.revision

      if (changed || state() !== "ready") lastActivity = Date.now()
      setCandidate(next)

      if (!changed) apply(!manual)
    } finally {
      if (!disposed) set("pending", false)
    }
  }

  createEffect(() => {
    if (state() === "ready") lastActivity = Date.now()
  })
  onMount(() => {
    const poll = () => void check()
    const paused = () => set("offline", true)

    const resume = () => {
      activity()
      poll()
    }

    const interval = setInterval(poll, 15_000)
    const events = ["keydown", "input", "pointerdown", "wheel"] as const

    for (const event of events) document.addEventListener(event, activity, { capture: true, passive: true })
    window.addEventListener("offline", paused)
    window.addEventListener("online", resume)
    window.addEventListener("focus", resume)
    document.addEventListener("visibilitychange", resume)
    onCleanup(() => {
      disposed = true
      clearInterval(interval)

      for (const event of events) document.removeEventListener(event, activity, true)
      window.removeEventListener("offline", paused)
      window.removeEventListener("online", resume)
      window.removeEventListener("focus", resume)
      document.removeEventListener("visibilitychange", resume)
    })
  })

  return (
    <Show when={props.paired && visible()}>
      <Show
        when={!deferred()}
        fallback={
          <div class="efp-web-later">
            <Button
              size="small"
              variant="neutral"
              title={language.t("efp.web.postponed")}
              onClick={() => set("deferred", "")}
            >
              EFP ↑ {candidate().revision.slice(0, 7)}
            </Button>
          </div>
        }
      >
        <aside class="efp-web-update" aria-live="polite">
          <strong>
            {language.t("efp.web.ready")} · {candidate().revision.slice(0, 7)}
          </strong>
          <p>
            {language.t(
              state() === "incompatible"
                ? "efp.web.incompatible"
                : state() !== "ready"
                  ? "efp.web.blocked"
                  : ui.typing
                    ? "efp.web.edit"
                    : "efp.web.countdown",
            )}
          </p>
          <div class="efp-web-update-actions">
            <Button
              variant="contrast"
              disabled={ui.pending || state() !== "ready" || ui.typing}
              onClick={() => void check(true)}
            >
              {language.t("efp.web.apply")}
            </Button>
            <Button variant="neutral" onClick={() => set("deferred", candidate().revision)}>
              {language.t("efp.web.later")}
            </Button>
          </div>
        </aside>
      </Show>
    </Show>
  )
}
