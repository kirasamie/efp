import { Effect, ManagedRuntime, Result } from "effect"
import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { AppBaseProviders, AppInterface } from "@/app"
import type { Locale } from "@/runtime/i18n/language"
import { createBrowserDraftStore } from "@/runtime/persistence/drafts"
import { ServerConnection } from "@/runtime/server/registry"
import { PlatformProvider, type Platform } from "./platform"
import { KeyboardInsets } from "./keyboard"
import { createWebLink, WebGateway, type WebSession } from "./efp-web-client"
import { WebPairing } from "./efp-web-pair"
import { WebUpdates } from "./efp-web-updates"

/** Mount the shared app only after pairing. Expiry suspends access without destroying open editor buffers. */
export function EfpWebApp(props: { platform: Platform; locale: Locale }) {
  const [session, setSession] = createSignal<WebSession>()

  const [ui, set] = createStore<{
    busy: boolean
    expired: boolean
    failure?: "pair" | "changed" | "offline"
  }>({ busy: false, expired: false })

  const link = createWebLink(() => set("expired", true))
  const runtime = ManagedRuntime.make(link.layer)
  const controller = new AbortController()

  async function connect(code?: string) {
    if (ui.busy) return
    set({ busy: true, failure: undefined })

    try {
      const result = await runtime.runPromise(
        Effect.flatMap(WebGateway, (gateway) => gateway.connect(code)).pipe(Effect.result),
        { signal: controller.signal },
      )

      if (controller.signal.aborted) return

      if (Result.isFailure(result)) {
        if (code || result.failure !== "pair") set("failure", result.failure)

        return
      }

      if (!session()) setSession(result.success)
      set("expired", false)
    } catch {
      if (!controller.signal.aborted) set("failure", "offline")
    } finally {
      if (!controller.signal.aborted) set("busy", false)
    }
  }

  const latest = async () => {
    const read = Effect.flatMap(WebGateway, (gateway) => gateway.version).pipe(Effect.orElseSucceed(() => undefined))

    return runtime.runPromise(read, { signal: controller.signal }).catch(() => undefined)
  }

  onMount(() => void connect())
  onCleanup(() => {
    controller.abort()
    void runtime.dispose()
  })

  const pairing = () => (
    <WebPairing busy={ui.busy} failure={ui.failure} reconnect={!!session()} submit={(code) => void connect(code)} />
  )

  return (
    <Show
      when={session()}
      keyed
      fallback={
        <PlatformProvider value={props.platform}>
          <AppBaseProviders locale={props.locale}>{pairing()}</AppBaseProviders>
        </PlatformProvider>
      }
    >
      {(workspace) => {
        const server: ServerConnection.Http = { type: "http", http: { url: workspace.origin } }
        const key = ServerConnection.key(server)

        const platform: Platform = {
          ...props.platform,
          draftStore: createBrowserDraftStore("efp-web-" + workspace.scope),
          efpWeb: { ...workspace, track: link.track, logout: link.logout, activity: link.activity },
          fetch: link.fetch,
        }

        return (
          <PlatformProvider value={platform}>
            <AppBaseProviders locale={props.locale}>
              <div class="contents" inert={ui.expired}>
                <AppInterface canonicalLocalServer={key} servers={[server]}>
                  <KeyboardInsets />
                  <WebUpdates
                    server={key}
                    initial={workspace}
                    activity={link.activity}
                    latest={latest}
                    paired={!ui.expired}
                  />
                </AppInterface>
              </div>
              <Show when={ui.expired}>{pairing()}</Show>
            </AppBaseProviders>
          </PlatformProvider>
        )
      }}
    </Show>
  )
}
