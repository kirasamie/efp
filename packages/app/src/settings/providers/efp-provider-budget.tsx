import {
  ProviderBudget,
  ProviderBudgetRate,
  type ProviderDirectory,
  type ProviderModel,
  type ProviderProfile,
  type ProviderSpending,
} from "@opencode/schema/efp-desktop-provider"
import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import { priced } from "@opencode/util/efp-budget"
import { Schema } from "effect"
import { createMemo, createSignal, For, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"

const currencyValid = Schema.is(ProviderBudget.fields.currency)
const limitValid = Schema.is(ProviderBudget.fields.limit)
const validRate = Schema.is(ProviderBudgetRate)
const validBudget = Schema.is(ProviderBudget)
const validTokens = Schema.is(ProviderBudgetRate.fields.contextTokens)
const validPrice = Schema.is(ProviderBudgetRate.fields.pricing.fields.inputPerMillion)

const fields = [
  { key: "contextTokens", label: "settings.efpProvider.budgetContext", mode: "numeric", valid: validTokens },
  { key: "outputTokens", label: "settings.efpProvider.budgetOutput", mode: "numeric", valid: validTokens },
  { key: "inputPerMillion", label: "settings.efpProvider.budgetInputPrice", mode: "decimal", valid: validPrice },
  { key: "outputPerMillion", label: "settings.efpProvider.budgetOutputPrice", mode: "decimal", valid: validPrice },
] as const

type Row = { id: string; currency: string } & Record<(typeof fields)[number]["key"], string>
type Draft = { enabled: boolean; currency: string; limit: string; media: string; rates: Row[] }
type Review = {
  edited: boolean
  value?: ProviderBudget | null
  issue?:
    | "settings.efpProvider.budgetInvalid"
    | "settings.efpProvider.budgetMissing"
    | "settings.efpProvider.budgetEmpty"
    | "settings.efpProvider.budgetConflict"
}

/** Accept decimal text, including small catalog rates, without converting empty fields or underflow to a free rate. */
function amount(value: string) {
  const text = value.trim().replace(",", ".")
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return NaN
  const number = Number(text)
  return number === 0 && /[1-9]/.test(text.split(/e/i)[0]) ? NaN : number
}

function rateFor(row: Row) {
  return {
    id: row.id,
    contextTokens: amount(row.contextTokens),
    outputTokens: amount(row.outputTokens),
    pricing: {
      currency: row.currency,
      inputPerMillion: amount(row.inputPerMillion),
      outputPerMillion: amount(row.outputPerMillion),
    },
  }
}

function initial(saved?: ProviderBudget): Draft {
  return {
    enabled: !!saved,
    currency: saved?.currency ?? "",
    limit: saved ? String(saved.limit) : "",
    media: saved?.mediaUsdRate === undefined ? "" : String(saved.mediaUsdRate),
    rates: saved?.rates.map((rate) => ({
      id: rate.id,
      currency: rate.pricing.currency,
      contextTokens: String(rate.contextTokens),
      outputTokens: String(rate.outputTokens),
      inputPerMillion: String(rate.pricing.inputPerMillion),
      outputPerMillion: String(rate.pricing.outputPerMillion),
    })) ?? [],
  }
}

/** The settings screen owns the draft across connection saves. Recheck model IDs against each fresh directory. */
export function createProviderBudgetDraft(directory: () => ProviderDirectory | undefined, onEdit: () => void) {
  const [draft, setDraft] = createStore(initial(directory()?.budget))
  const [original, setOriginal] = createSignal(JSON.stringify(draft))
  const [recent, setRecent] = createSignal<Pick<ProviderDirectory, "revision" | "spending"> & { updated: number }>()
  const stale = () => !!recent() && recent()?.revision !== directory()?.revision
  const rows = () => (recent() ?? directory())?.spending ?? []
  const savedDraft = createMemo(() => JSON.stringify(initial(directory()?.budget)))
  const review = createMemo<Review>(() => {
    const saved = directory()
    if (original() !== savedDraft()) return { edited: true, issue: "settings.efpProvider.budgetConflict" }
    if (!draft.enabled) return saved?.budget ? { edited: true, value: null } : { edited: false }
    const edited = JSON.stringify(draft) !== original()
    // The broker also validates retained rates when saving only roles after a connection edit.
    if (draft.rates.some((row) => !saved?.models.some((model) => row.id === model.id)))
      return { edited, issue: "settings.efpProvider.budgetMissing" }
    if (!edited) return { edited: false }
    const value = {
      currency: draft.currency,
      limit: amount(draft.limit),
      ...(draft.currency !== "USD" && draft.media !== "" && { mediaUsdRate: amount(draft.media) }),
      rates: draft.rates.map(rateFor),
    }
    if (!value.rates.length) return { edited: true, issue: "settings.efpProvider.budgetEmpty" }
    if (
      !validBudget(value) ||
      new Set(value.rates.map((row) => row.id)).size !== value.rates.length ||
      value.rates.some((row) => row.pricing.currency !== value.currency || row.outputTokens > row.contextTokens)
    ) return { edited: true, issue: "settings.efpProvider.budgetInvalid" }
    return { edited: true, value }
  })

  function edit(update: (value: Draft) => void) {
    onEdit()
    setDraft(produce(update))
  }

  function reset() {
    const value = initial(directory()?.budget)
    setOriginal(JSON.stringify(value))
    setDraft(value)
  }

  /** Refresh only the read-only snapshot. An external edit must never advance the draft's write revision. */
  function spending(snapshot: ProviderDirectory) {
    setRecent({ revision: snapshot.revision, spending: snapshot.spending, updated: Date.now() })
  }

  function sync(preserve: boolean) {
    setRecent(undefined)
    if (!preserve) reset()
  }

  function undo() {
    onEdit()
    reset()
  }

  return { draft, edit, review, undo, sync, spending, recent, stale, rows }
}

/** Only use facts from the exact selected connection, physical model and pricing currency. */
function catalogRate(
  row: Row,
  directory: ProviderDirectory,
  selected: ProviderProfile | null,
  catalog: readonly ProviderModel[],
) {
  const model = directory.models.find((item) => item.id === row.id)
  if (!model || model.revision !== selected?.revision) return
  const matches = catalog.filter((item) => item.id === model.modelId)
  const item = matches[0]
  if (matches.length !== 1 || !item || item.conflicting || !validTokens(item.contextLength)) return
  const price = item.textPrice
  if (!price || price.currency !== row.currency) return
  if (!validPrice(price.inputPerMillion) || !validPrice(price.outputPerMillion)) return
  const output = item.maxCompletionTokens
  return {
    contextTokens: String(item.contextLength),
    outputTokens: validTokens(output) && output <= item.contextLength ? String(output) : "",
    inputPerMillion: String(price.inputPerMillion),
    outputPerMillion: String(price.outputPerMillion),
  }
}

/** Edit a per-session ceiling independently of role templates, without initiating catalog requests. */
export function EfpProviderBudget(props: {
  editor: ReturnType<typeof createProviderBudgetDraft>
  directory: ProviderDirectory
  labels: ReadonlyMap<string, string>
  selected: ProviderProfile | null
  catalog: readonly ProviderModel[]
  onRefresh: () => void
}) {
  const language = useLanguage()
  const draft = props.editor.draft
  const edit = props.editor.edit
  const [choice, setChoice] = createSignal("")
  const available = createMemo(() =>
    props.directory.models.filter((model) => !draft.rates.some((row) => row.id === model.id))
  )
  const canAdd = () => draft.rates.length < 16 && currencyValid(draft.currency)
  const locked = () => !!draft.limit || !!draft.media || draft.rates.length > 0
  const decimals = createMemo(() => new Intl.NumberFormat(language.locale(), { maximumFractionDigits: 6 }))
  const money = (micros: number) => decimals().format(micros / 1_000_000)

  function add() {
    const id = choice()
    if (!canAdd() || !available().some((model) => model.id === id)) return
    edit((value) => {
      value.rates.push({
        id, currency: value.currency, contextTokens: "", outputTokens: "", inputPerMillion: "", outputPerMillion: "",
      })
    })
    setChoice("")
  }

  return (
    <div data-component="efp-provider-budget" class="flex min-w-0 flex-col gap-2 border-t border-v2-border-border-base pt-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <label class="flex items-center gap-2 text-12-medium text-v2-text-text-base">
          <input
            type="checkbox"
            data-action="efp-budget-enabled"
            checked={draft.enabled}
            onChange={(event) => {
              const enabled = event.currentTarget.checked
              edit((value) => { value.enabled = enabled })
            }}
          />
          {language.t("settings.efpProvider.budgetTitle")}
        </label>
        <Show when={props.editor.review().edited}>
          <Button
            type="button"
            data-action="efp-budget-revert"
            onClick={() => {
              props.editor.undo()
              setChoice("")
            }}
          >
            {language.t("settings.efpProvider.budgetRevert")}
          </Button>
        </Show>
      </div>
      <p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.budgetScope")}</p>
      <Show when={props.editor.review().value === null}>
        <p role="status" class="text-12-medium text-v2-text-text-base">{language.t("settings.efpProvider.budgetOff")}</p>
      </Show>
      <Show when={draft.enabled}>
        <div class="grid min-w-0 grid-cols-2 gap-2">
          <TextField
            data-action="efp-budget-currency"
            label={language.t("settings.efpProvider.budgetCurrency")}
            autocomplete="off"
            maxLength={3}
            value={draft.currency}
            disabled={locked()}
            validationState={draft.currency && !currencyValid(draft.currency) ? "invalid" : undefined}
            onChange={(text) => edit((value) => { value.currency = text.toUpperCase() })}
          />
          <TextField
            data-action="efp-budget-limit"
            label={language.t("settings.efpProvider.budgetLimit")}
            inputmode="decimal"
            autocomplete="off"
            disabled={!currencyValid(draft.currency)}
            value={draft.limit}
            validationState={draft.rates.length && !limitValid(amount(draft.limit)) ? "invalid" : undefined}
            onChange={(text) => edit((value) => { value.limit = text })}
          />
        </div>
        <Show when={locked()}>
          <p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.budgetLocked")}</p>
        </Show>
        <Show when={currencyValid(draft.currency) && draft.currency !== "USD"}>
          <TextField
            data-action="efp-budget-media"
            label={language.t("settings.efpProvider.budgetMedia", { currency: draft.currency })}
            description={language.t("settings.efpProvider.budgetMediaHint")}
            inputmode="decimal"
            autocomplete="off"
            value={draft.media}
            validationState={draft.media && !(amount(draft.media) > 0 && amount(draft.media) <= 1_000_000) ? "invalid" : undefined}
            onChange={(text) => edit((value) => { value.media = text })}
          />
        </Show>
        <p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.budgetRates")}</p>
        <Show when={available().length && draft.rates.length < 16}>
          <div class="flex flex-wrap items-end gap-2">
            <label class="flex min-w-0 flex-1 flex-col gap-1 text-12-medium text-v2-text-text-base">
              {language.t("settings.efpProvider.budgetModel")}
              <select
                class="min-h-8 min-w-0 truncate rounded-md border border-v2-border-border-base bg-v2-background-background-base px-2"
                data-action="efp-budget-model"
                title={props.labels.get(choice())}
                disabled={!canAdd()}
                onChange={(event) => setChoice(event.currentTarget.value)}
              >
                <option value="" selected={!choice()}>{language.t("settings.efpProvider.budgetChoose")}</option>
                <For each={available()}>
                  {(item) => <option value={item.id} selected={choice() === item.id}>{props.labels.get(item.id)}</option>}
                </For>
              </select>
            </label>
            <Button type="button" data-action="efp-budget-add" disabled={!canAdd() || !choice()} onClick={add}>
              {language.t("settings.efpProvider.budgetAdd")}
            </Button>
          </div>
        </Show>
        <For each={draft.rates}>
          {(row, index) => {
            const model = props.labels.get(row.id)
            const opened = !model || !row.contextTokens
            const facts = createMemo(() => catalogRate(row, props.directory, props.selected, props.catalog))
            const reserve = createMemo(() => {
              const rate = rateFor(row)
              if (!model || !validRate(rate) || rate.outputTokens > rate.contextTokens) return
              return priced(rate.pricing, rate.contextTokens, rate.outputTokens)
            })
            return (
              <details
                open={opened}
                class="min-w-0 rounded-md border border-v2-border-border-base p-2 text-12-regular text-v2-text-text-base"
              >
                <summary class="cursor-pointer break-all">
                  {model ?? row.id}
                  <span class="mt-1 block text-11-regular text-v2-text-text-weak">
                    <Show when={model} fallback={language.t("settings.efpProvider.budgetMissing")}>
                      <Show when={reserve() !== undefined} fallback={language.t("settings.efpProvider.budgetIncomplete")}>
                        {language.t("settings.efpProvider.budgetReserve", {
                          value: money(reserve() ?? 0), currency: row.currency,
                        })}
                      </Show>
                    </Show>
                  </span>
                </summary>
                <div class="mt-2 grid min-w-0 grid-cols-2 gap-2">
                  <For each={fields}>
                    {(field) => (
                      <TextField
                        label={language.t(field.label, { currency: row.currency })}
                        data-action={"efp-budget-" + field.key}
                        inputmode={field.mode}
                        autocomplete="off"
                        value={row[field.key]}
                        validationState={
                          !field.valid(amount(row[field.key])) ||
                          (field.key === "outputTokens" && amount(row.outputTokens) > amount(row.contextTokens))
                            ? "invalid"
                            : undefined
                        }
                        onChange={(text) => edit((value) => { value.rates[index()][field.key] = text })}
                      />
                    )}
                  </For>
                </div>
                <div class="mt-2 flex flex-wrap gap-2">
                  <Show when={facts()}>
                    {(values) => (
                      <Button
                        type="button"
                        data-action="efp-budget-catalog"
                        disabled={!fields.some(({ key }) => !row[key] && values()[key])}
                        onClick={() => edit((value) => {
                          const rate = value.rates[index()]
                          for (const { key } of fields) rate[key] ||= values()[key]
                        })}
                      >
                        {language.t("settings.efpProvider.budgetCatalog")}
                      </Button>
                    )}
                  </Show>
                  <Button
                    type="button"
                    data-action="efp-budget-remove"
                    aria-label={language.t("settings.efpProvider.budgetRemoveModel", { model: model ?? row.id })}
                    onClick={() => edit((value) => { value.rates.splice(index(), 1) })}
                  >
                    {language.t("settings.efpProvider.budgetRemove")}
                  </Button>
                </div>
              </details>
            )
          }}
        </For>
      </Show>
      <Show when={props.editor.review().issue}>
        {(issue) => (
          <p role="status" class="text-11-regular" classList={{
            "text-v2-text-text-weak": issue() === "settings.efpProvider.budgetEmpty",
            "text-v2-state-fg-danger": issue() !== "settings.efpProvider.budgetEmpty",
          }}>
            {language.t(issue())}
          </p>
        )}
      </Show>
      <Show when={props.directory.budget || props.directory.spending?.length}>
        <div class="flex flex-wrap items-center gap-2">
          <Button type="button" data-action="efp-budget-refresh" onClick={props.onRefresh}>
            {language.t("settings.efpProvider.budgetRefresh")}
          </Button>
          <Show when={!props.editor.stale() && props.editor.recent()}>
            {(snapshot) => (
              <span role="status" class="text-11-regular text-v2-text-text-weak">
                {language.t("settings.efpProvider.budgetUpdated", {
                  time: new Date(snapshot().updated).toLocaleTimeString(language.locale()),
                })}
              </span>
            )}
          </Show>
        </div>
        <Show
          when={!props.editor.stale()}
          fallback={<p role="alert" class="text-11-regular text-v2-state-fg-danger">{language.t("settings.efpProvider.budgetStale")}</p>}
        >
          <Show
            when={props.editor.rows().length}
            fallback={<p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.budgetNoSpending")}</p>}
          >
            <RecentSpending rows={props.editor.rows()} currency={props.directory.budget?.currency} money={money} />
          </Show>
        </Show>
      </Show>
    </div>
  )
}

/** These are local calculations and reservations, including unknown outcomes held against the limit. */
function RecentSpending(props: { rows: readonly ProviderSpending[]; currency?: string; money: (micros: number) => string }) {
  const language = useLanguage()
  const counts = createMemo(() => new Intl.NumberFormat(language.locale()))
  return (
    <details
      class="text-11-regular text-v2-text-text-weak"
      data-component="efp-budget-spending"
      open={props.rows.some((row) => row.uncertain)}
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
