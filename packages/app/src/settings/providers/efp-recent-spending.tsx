import type { ProviderSpending } from "@opencode/schema/efp-desktop-provider"
import { createMemo, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"

/** The same estimates and unresolved reservations appear for either owner of the chat budget. */
export function RecentSpending(props: { rows: readonly ProviderSpending[]; currency?: string; money: (micros: number) => string; expanded?: boolean }) {
  const language = useLanguage()
  const counts = createMemo(() => new Intl.NumberFormat(language.locale()))
  return (
    <details
      class="text-11-regular text-v2-text-text-weak"
      data-component="efp-budget-spending"
      open={props.expanded || props.rows.some((row) => row.uncertain)}
    >
      <summary class="cursor-pointer text-12-medium text-v2-text-text-base">
        {language.t("settings.efpProvider.budgetRecent")}
      </summary>
      <ul class="mt-1 flex flex-col gap-1 tabular-nums">
        <For each={props.rows.slice(0, 8)}>
          {(row) => (
            <li class="border-t border-v2-border-border-base py-1">
              <p class="text-v2-text-text-base">
                {language.t(
                  row.currency === props.currency
                    ? "settings.efpProvider.budgetSession"
                    : "settings.efpProvider.budgetHistoryCurrency",
                  {
                    session: row.session,
                    currency: row.currency,
                    remaining: props.money(row.remainingMicros),
                    limit: props.money(row.limitMicros),
                  },
                )}
              </p>
              <p>{language.t("settings.efpProvider.budgetCharges", {
                calculated: props.money(row.calculatedMicros),
                reserved: props.money(row.reservedMicros),
                currency: row.currency,
              })}</p>
              <p>{language.t("settings.efpProvider.budgetTokens", {
                requests: counts().format(row.requests),
                input: counts().format(row.inputTokens),
                output: counts().format(row.outputTokens),
              })}</p>
              <Show when={row.uncertain}>
                <p class="text-v2-state-fg-danger">{language.t("settings.efpProvider.budgetUnknown")}</p>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </details>
  )
}
