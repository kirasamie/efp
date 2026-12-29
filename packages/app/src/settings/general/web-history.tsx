import { Button } from "@opencode/ui/button"
import { Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { Platform } from "@/runtime/platform/platform"
import { SettingsRow } from "@/settings/row"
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
          <Show when={props.web.managed}><p>{language.t("efp.web.managed")}</p></Show>
        </div>
      }
    >
      <Button variant="neutral" onClick={logout}>{language.t("efp.web.signout")}</Button>
    </SettingsRow>
  )
}
