import { Button } from "@opencode/ui/button"
import { Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import type { ProviderConnectionState } from "@/runtime/platform/efp-provider-connection"
import { useSettingsDialog } from "@/settings/command"

/** Offers the same non-blocking setup on first launch and alongside an unsent draft. */
export function EfpSetupNotice() {
  const platform = usePlatform()
  const notice = () => {
    const state = platform.efpProviderConnection?.state()
    if (state === "required" || state === "model-required" || state === "failed") return state
  }
  return <Show when={notice()}>{(state) => <ProviderSetupNotice state={state()} />}</Show>
}

/** Guides the user to the provider settings while their draft remains open. */
function ProviderSetupNotice(props: { state: Extract<ProviderConnectionState, "required" | "model-required" | "failed"> }) {
  const language = useLanguage()
  const openSettings = useSettingsDialog("providers")
  const messages = {
    required: "settings.efpProvider.connectBeforeSending",
    "model-required": "settings.efpProvider.selectBeforeSending",
    failed: "settings.efpProvider.retryBeforeSending",
  } as const
  return (
    <div role="status" class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-v2-border-border-base p-2 text-12-medium">
      <span>{language.t(messages[props.state])}</span>
      <Button type="button" size="small" onClick={openSettings}>
        {language.t("settings.efpProvider.openSettings")}
      </Button>
    </div>
  )
}
