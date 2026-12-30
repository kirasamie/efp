import { For, Show, createMemo } from "solid-js"
import type { MoneyBilling } from "@opencode/client/promise"
import { usePlugin } from "@opencode/plugin/gui"
import { useI18n } from "@opencode/ui/context/i18n"
import { estimate, rate, receipt } from "./billing"
import type definition from "./index"

const targets = ["", "RUB", "USD", "EUR", "CNY", "GBP", "JPY"] as const

/** Show unconverted receipts at all times. Only a complete bill can opt into a local estimate. */
export function BillingView(props: { billing: MoneyBilling }) {
  const ctx = usePlugin<typeof definition>()
  const i18n = useI18n()
  const display = ctx.stores.display
  const target = () => display.value?.target ?? ""
  const sources = createMemo(() =>
    props.billing.amounts.map((item) => item.currency).filter((code) => code !== target()),
  )
  const converted = createMemo(() => estimate(props.billing, display.value, i18n.locale()))
  const field = "min-w-0 rounded border border-border-base bg-background-base px-2 py-1 text-text-strong"

  return (
    <section
      data-slot="session-billing"
      aria-label={ctx.t("billing.title")}
      class="flex flex-col gap-3 rounded-lg border border-border-base p-3 text-12-regular text-text-base"
    >
      <div class="text-12-medium text-text-strong">{ctx.t("billing.title")}</div>
      <For each={props.billing.amounts}>
        {(entry) => (
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <span>{entry.currency}</span>
            <span class="break-all tabular-nums text-text-strong">
              {receipt(i18n.locale(), entry.currency, entry.amount)}
            </span>
          </div>
        )}
      </For>
      <Show when={props.billing.partial}>
        <p class="text-text-weak">
          {props.billing.amounts.length ? ctx.t("billing.partial") : ctx.t("billing.unknown")}
        </p>
      </Show>
      <Show when={!props.billing.partial && props.billing.amounts.length && display.ready()}>
        <label class="flex flex-wrap items-center justify-between gap-2">
          <span>{ctx.t("billing.display")}</span>
          <select
            class={field}
            aria-label={ctx.t("billing.display")}
            onChange={(event) => {
              const selected = targets.find((code) => code === event.currentTarget.value)
              if (selected !== undefined)
                display.update((draft) => {
                  draft.target = selected
                })
            }}
          >
            <For each={targets}>
              {(code) => (
                <option value={code} selected={target() === code}>
                  {code || ctx.t("billing.original")}
                </option>
              )}
            </For>
          </select>
        </label>
        <Show when={target() && sources().length}>
          <div class="text-text-weak">{ctx.t("billing.manual")}</div>
          <For each={sources()}>
            {(source) => {
              const key = () => target() + "/" + source
              const raw = () => display.value?.rates[key()] ?? ""
              const invalid = () => !!raw() && !rate(raw())
              return (
                <div>
                  <label class="flex flex-wrap items-center gap-2">
                    <span>1 {target()} =</span>
                    <input
                      class={field + " w-24 grow tabular-nums"}
                      inputmode="decimal"
                      maxlength={24}
                      aria-label={ctx.t("billing.rate", { target: target(), source })}
                      value={raw()}
                      aria-invalid={invalid()}
                      onInput={(event) => {
                        const value = event.currentTarget.value
                        const pair = key()
                        display.update((draft) => {
                          draft.rates[pair] = value
                        })
                      }}
                    />
                    <span>{source}</span>
                  </label>
                  <Show when={invalid()}>
                    <p role="alert">{ctx.t("billing.invalid")}</p>
                  </Show>
                </div>
              )
            }}
          </For>
          <output
            class="flex flex-wrap items-baseline justify-between gap-2 text-12-medium text-text-strong"
            aria-live="polite"
          >
            <span>{ctx.t("billing.estimate")}</span>
            <span class="tabular-nums">{converted() ?? "—"}</span>
          </output>
        </Show>
      </Show>
    </section>
  )
}
