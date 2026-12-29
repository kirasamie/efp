import { Button } from "@opencode/ui/button"
import type { EfpWebSpending } from "@opencode/schema/efp-web"
import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { Platform } from "@/runtime/platform/platform"
import { SettingsRow } from "@/settings/row"
import { RecentSpending } from "@/settings/providers/efp-recent-spending"
import "./web-history.css"

/** Show the paired history and loaded bundle, even if a newer client is waiting for idle time. */
export function WebHistorySetting(props: { web: NonNullable<Platform["efpWeb"]> }) {
  const language = useLanguage()
  const revision: string | undefined = import.meta.env.VITE_EFP_WEB_REVISION

  async function logout() {
    const busy = props.web.activity?.()
    if (busy?.dirty || busy?.writing) return window.alert(language.t("efp.web.unsaved"))
    await props.web.logout?.().catch(() => window.alert(language.t("efp.web.offline")))
  }

  return (
    <SettingsRow
      align="start"
      title={language.t("efp.web.history.title")}
      description={
        <div class="efp-web-history">
          <div>
            <Show when={props.web.shared}>{language.t("efp.web.shared")} · </Show>
            <bdi>{props.web.origin}</bdi>
            <div><bdi>{props.web.directory}</bdi></div>
          </div>
          <dl>
            <Show when={props.web.history}>
              {(history) => (
                <div>
                  <dt>{language.t("efp.web.history.id")}</dt>
                  <dd><code dir="ltr">{history().id.slice(0, 12)}</code></dd>
                </div>
              )}
            </Show>
            <Show when={revision}>
              {(sha) => (
                <div>
                  <dt>{language.t("efp.web.history.client")}</dt>
                  <dd><code dir="ltr" title={sha()}>{sha().slice(0, 8)}</code></dd>
                </div>
              )}
            </Show>
          </dl>
          <p>
            <Show when={props.web.history} fallback={language.t("efp.web.history.legacy")}>
              {(history) => (
                <>
                  {language.t(history().storage === "web-data" ? "efp.web.history.volume" : "efp.web.history.profile")}{" "}
                  {language.t("efp.web.history.compare")}
                </>
              )}
            </Show>
          </p>
          <Show when={props.web.managed && props.web.shared}><p>{language.t("efp.web.managed")}</p></Show>
          <Show when={props.web.spending} keyed>{(read) => <WebSpending read={read} />}</Show>
        </div>
      }
    >
      <Button variant="neutral" onClick={logout}>{language.t("efp.web.signout")}</Button>
    </SettingsRow>
  )
}

type Snapshot =
  | { status: "loading" | "failed" }
  | { status: "ready"; data: EfpWebSpending; time: Date }

/** Reading spending is local to the authenticated server. It never requests a model response. */
function WebSpending(props: { read: (signal: AbortSignal) => Promise<EfpWebSpending> }) {
  const language = useLanguage()
  const [snapshot, setSnapshot] = createSignal<Snapshot>({ status: "loading" })
  const ready = createMemo(() => {
    const result = snapshot()
    return result.status === "ready" ? result : undefined
  })
  const decimals = createMemo(() => new Intl.NumberFormat(language.locale(), { maximumFractionDigits: 6 }))
  const controller = new AbortController()
  async function refresh() {
    setSnapshot({ status: "loading" })
    try {
      const data = await props.read(controller.signal)
      if (!controller.signal.aborted) setSnapshot({ status: "ready", data, time: new Date() })
    } catch {
      if (!controller.signal.aborted) setSnapshot({ status: "failed" })
    }
  }
  onMount(() => void refresh())
  onCleanup(() => controller.abort())
  return (
    <div class="grid gap-2" data-component="efp-web-spending">
      <Show when={ready()} keyed>
        {({ data, time }) => (
          <>
            <p>{language.t("efp.web.budget", { limit: decimals().format(data.limit), currency: data.currency })}</p>
            <Show when={data.recent.length} fallback={<p>{language.t("settings.efpProvider.budgetNoSpending")}</p>}>
              <RecentSpending
                expanded
                rows={data.recent}
                currency={data.currency}
                money={(micros) => decimals().format(micros / 1_000_000)}
              />
            </Show>
            <p role="status">{language.t("settings.efpProvider.budgetUpdated", {
              time: time.toLocaleTimeString(language.locale()),
            })}</p>
          </>
        )}
      </Show>
      <Show when={snapshot().status === "failed"}>
        <p role="alert" class="text-v2-state-fg-danger">{language.t("efp.web.spendingFailed")}</p>
      </Show>
      <Button
        class="justify-self-start"
        variant="neutral"
        data-action="efp-budget-refresh"
        disabled={snapshot().status === "loading"}
        onClick={() => void refresh()}
      >
        {language.t(snapshot().status === "loading" ? "common.loading" : "settings.efpProvider.budgetRefresh")}
      </Button>
    </div>
  )
}
