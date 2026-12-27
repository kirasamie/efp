import { efpDesktopEfforts } from "@opencode/schema/efp-desktop-runtime"
import { For } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { venice } from "./efp-provider-presets"

/** Shows only saved credential availability, never a live check or a claim that the key is valid. */
export function EfpProviderMedia(props: { ready: boolean }) {
  const language = useLanguage()
  return (
    <div
      class="flex min-w-0 flex-col gap-2 rounded-md border border-v2-border-border-base p-3 text-11-regular text-v2-text-text-weak"
      data-component="efp-provider-media"
      data-ready={props.ready}
    >
      <p class="text-12-medium text-v2-text-text-base" role="status">
        {language.t(props.ready ? "settings.efpProvider.mediaReady" : "settings.efpProvider.mediaSetup")}
      </p>
      <p>{language.t("settings.efpProvider.mediaChoice")}</p>
      <div class="overflow-x-auto">
        <table class="w-full min-w-[400px] table-fixed text-left [overflow-wrap:anywhere]">
          <caption class="sr-only">{language.t("settings.efpProvider.mediaTable")}</caption>
          <thead class="text-v2-text-text-base">
            <tr>
              <th scope="col" class="w-[16%]">{language.t("settings.efpProvider.mediaEffort")}</th>
              <th scope="col" class="w-[26%]">{language.t("settings.efpProvider.mediaCode")}</th>
              <th scope="col" class="w-[24%]">{language.t("settings.efpProvider.mediaEdit")}</th>
              <th scope="col" class="w-[21%]">{language.t("settings.efpProvider.mediaGenerate")}</th>
              <th scope="col">{language.t("settings.efpProvider.mediaVideo")}</th>
            </tr>
          </thead>
          <tbody>
            <For each={efpDesktopEfforts}>
              {(effort) => (
                <tr class="border-t border-v2-border-border-base align-top">
                  <th scope="row" class="py-1 text-v2-text-text-base">
                    {language.t(`settings.efpProvider.autoEffort.${effort}`)}
                  </th>
                  <td class="py-1 pr-2">{venice.decision[effort]}</td>
                  <td class="py-1 pr-2">{venice.media[effort].edit}</td>
                  <td class="py-1 pr-2">{venice.media[effort].generate}</td>
                  <td class="py-1">{venice.media[effort].video}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
      <p>{language.t("settings.efpProvider.mediaManual")}</p>
      <p class="text-v2-text-text-base">{language.t("settings.efpProvider.mediaConsent")}</p>
    </div>
  )
}
