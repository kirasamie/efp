import {
  agentProfileKey,
  validAgentProfileName,
  type ProviderAgentApproval,
  type ProviderAgentCheck,
  type ProviderAgentLibrary,
  type ProviderAgentRequest,
  type ProviderDirectory,
  type ProviderRouting,
} from "@opencode/schema/efp-desktop-provider"
import { efpDesktopEfforts, type EfpDesktopEffort } from "@opencode/schema/efp-desktop-runtime"
import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import { batch, createMemo, createSignal, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"

type Proposal = NonNullable<ProviderAgentLibrary["proposal"]>
type Reply = {
  library?: ProviderAgentLibrary
  action?: ProviderAgentRequest["action"]
  draft?: ProviderRouting
}
const flags = [
  { field: "uncensoredOnly", action: "efp-agent-uncensored" },
  { field: "requireWorker", action: "efp-agent-worker" },
  { field: "independentReview", action: "efp-agent-review" },
] as const
const selectClass = "min-h-8 truncate rounded-md border border-v2-border-border-base bg-v2-background-background-base px-2"

/** Keep unsaved filters across directory changes. Library versions and proposals belong to one directory only. */
export function createAgentProfileEditor(
  request: (input: ProviderAgentRequest, receive: (result?: ProviderAgentLibrary) => void) => void,
) {
  const [fields, setFields] = createStore({
    effort: "standard" as EfpDesktopEffort,
    minContext: "0",
    uncensoredOnly: true,
    requireWorker: false,
    independentReview: false,
    name: "",
  })
  return { fields, setFields, request }
}

/** The rules attached to a proposal stay independent of the editable search filters. */
export function AgentConditions(props: { check: ProviderAgentCheck }) {
  const language = useLanguage()
  const conditions = () => [
    language.t("settings.efpProvider.agent.minimum", {
      value: new Intl.NumberFormat(language.locale()).format(props.check.rules.minContext),
    }),
    ...flags.map(({ field }) => props.check.rules[field]
      ? language.t(`settings.efpProvider.agent.${field}`)
      : language.t(`settings.efpProvider.agent.optional.${field}`)),
  ]
  return <span class="text-11-regular text-v2-text-text-weak">{conditions().join(" · ")}</span>
}

/** Replace just one level, clearing old overrides where the proposal relies on inheritance. */
function transfer(draft: ProviderRouting, proposal: Proposal): ProviderRouting {
  const { effort } = proposal
  const next = {
    decision: { ...draft.decision, [effort]: proposal.decision },
    worker: { ...draft.worker },
    review: { ...draft.review },
  }
  for (const role of ["worker", "review"] as const) {
    const id = proposal[role]
    if (id) next[role][effort] = id
    else delete next[role][effort]
  }
  return next
}

/** Read saved catalog facts on demand. Only an explicit transfer can modify the routing draft. */
export function EfpAgentProfiles(props: {
  editor: ReturnType<typeof createAgentProfileEditor>
  directory: ProviderDirectory
  routing: ProviderRouting
  labels: ReadonlyMap<string, string>
  disabled: boolean
  budgetEdited: boolean
  onTransfer: (routing: ProviderRouting, approval: ProviderAgentApproval) => void
}) {
  const language = useLanguage()
  const { fields, setFields, request } = props.editor
  const expectedRevision = props.directory.revision
  const [reply, setReply] = createSignal<Reply>({})
  const [choice, setChoice] = createStore({ name: "", confirm: "" })
  const library = () => reply().library
  const selected = () => library()?.items.find((item) => item.name === choice.name)
  const name = () => fields.name.trim()
  const full = () => library()?.items.length === 8
  const invalid = () => !validAgentProfileName(name()) ||
    library()?.items.some((item) => agentProfileKey(item.name) === agentProfileKey(name()))
  const check = createMemo<ProviderAgentCheck | undefined>(() => {
    if (!/^\d+$/.test(fields.minContext) || Number(fields.minContext) > 100_000_000) return
    return {
      effort: fields.effort,
      rules: {
        minContext: Number(fields.minContext),
        uncensoredOnly: fields.uncensoredOnly,
        requireWorker: fields.requireWorker,
        independentReview: fields.independentReview,
      },
    }
  })
  const proposal = createMemo(() => {
    const current = reply()
    if (current.action !== "recommend" && current.action !== "load") return
    if (current.draft === props.routing && !current.library?.issue) return current.library?.proposal
  })

  /** Drop previews on edits without forgetting the version required to modify the saved list. */
  function clear() {
    const value = library()
    setReply(value ? { library: { version: value.version, items: value.items } } : {})
    setChoice("confirm", "")
  }

  function send(input: ProviderAgentRequest) {
    if (props.disabled) return
    const draft = props.routing
    clear()
    request(input, (result) => batch(() => {
      setReply({ library: result, action: input.action, draft })
      if (!result) return
      if (!result.issue && input.action === "save") {
        setChoice("name", input.name)
        setFields("name", "")
      }
      if (!selected()) setChoice("name", "")
    }))
  }

  function saved(action: "load" | "remove") {
    const value = library()
    const item = selected()
    if (!value || !item || (action === "remove" && choice.confirm !== item.name)) return
    send({ action, expectedRevision, version: value.version, name: item.name })
  }

  function save() {
    const value = library()
    const filters = check()
    if (!value || !filters || invalid() || full()) return
    send({ action: "save", expectedRevision, version: value.version, name: name(), routing: props.routing, ...filters })
  }

  function useProposal(value: Proposal) {
    if (props.disabled || props.budgetEdited || value !== proposal()) return
    const { effort, rules, proof } = value
    batch(() => {
      props.onTransfer(transfer(props.routing, value), { effort, rules, proof })
      setFields("effort", effort)
      clear()
    })
  }

  return (
    <details
      data-component="efp-agent-profiles"
      class="min-w-0 rounded-md border border-v2-border-border-base px-3 py-2 text-12-regular text-v2-text-text-base"
      onToggle={(event) => {
        if (event.currentTarget.open) send({ action: "list", expectedRevision })
        else clear()
      }}
    >
      <summary
        class="cursor-pointer text-12-medium"
        data-action="efp-agent-toggle"
        aria-disabled={props.disabled}
        onClick={(event) => { if (props.disabled) event.preventDefault() }}
      >
        {language.t("settings.efpProvider.agent.title")}
      </summary>
      <fieldset disabled={props.disabled} class="mt-2 flex min-w-0 flex-col gap-3">
        <p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.agent.hint")}</p>
        <div class="grid min-w-0 gap-2 sm:grid-cols-2">
          <label class="flex min-w-0 flex-col gap-1 text-12-medium">
            {language.t("settings.efpProvider.agent.effort")}
            <select
              class={selectClass}
              data-action="efp-agent-effort"
              onChange={(event) => {
                const value = efpDesktopEfforts.find((item) => item === event.currentTarget.value)
                if (value) setFields("effort", value)
                clear()
              }}
            >
              <For each={efpDesktopEfforts}>
                {(level) => <option value={level} selected={level === fields.effort}>{language.t(`settings.efpProvider.autoEffort.${level}`)}</option>}
              </For>
            </select>
          </label>
          <TextField
            label={language.t("settings.efpProvider.agent.minContext")}
            data-action="efp-agent-context"
            inputmode="numeric"
            autocomplete="off"
            maxLength={10}
            value={fields.minContext}
            validationState={check() ? undefined : "invalid"}
            onChange={(text) => {
              setFields("minContext", text)
              clear()
            }}
          />
        </div>
        <Show when={!check()}>
          <p role="alert" class="text-11-regular text-v2-state-fg-danger">{language.t("settings.efpProvider.agent.contextInvalid")}</p>
        </Show>
        <div class="flex flex-wrap gap-x-4 gap-y-1">
          <For each={flags}>
            {({ field, action }) => (
              <label class="flex items-center gap-2">
                <input
                  type="checkbox"
                  data-action={action}
                  checked={fields[field]}
                  onChange={(event) => {
                    setFields(field, event.currentTarget.checked)
                    clear()
                  }}
                />
                {language.t(`settings.efpProvider.agent.${field}`)}
              </label>
            )}
          </For>
        </div>
        <div>
          <Button
            type="button"
            data-action="efp-agent-recommend"
            disabled={!check()}
            onClick={() => {
              const filters = check()
              if (filters) send({ action: "recommend", expectedRevision, ...filters })
            }}
          >
            {language.t("settings.efpProvider.agent.recommend")}
          </Button>
        </div>
        <div class="flex flex-wrap items-end gap-2">
          <label class="flex min-w-0 flex-1 flex-col gap-1 text-12-medium">
            {language.t("settings.efpProvider.agent.library", { count: library()?.items.length ?? "–" })}
            <select
              class={selectClass}
              data-action="efp-agent-select"
              disabled={!library()?.items.length}
              onChange={(event) => {
                setChoice("name", event.currentTarget.value)
                clear()
              }}
            >
              <option value="" selected={!choice.name}>{language.t("settings.efpProvider.agent.choose")}</option>
              <For each={library()?.items}>
                {(item) => (
                  <option value={item.name} selected={choice.name === item.name}>
                    {item.name} · {language.t(`settings.efpProvider.autoEffort.${item.effort}`)}
                  </option>
                )}
              </For>
            </select>
          </label>
          <Button type="button" data-action="efp-agent-load" disabled={!selected()} onClick={() => saved("load")}>
            {language.t("settings.efpProvider.agent.load")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            data-action="efp-agent-remove"
            disabled={!selected()}
            onClick={() => {
              clear()
              setChoice("confirm", choice.name)
            }}
          >
            {language.t("common.delete")}
          </Button>
          <Button type="button" variant="ghost" data-action="efp-agent-refresh" onClick={() => send({ action: "list", expectedRevision })}>
            {language.t("settings.efpProvider.agent.refresh")}
          </Button>
        </div>
        <Show when={choice.confirm && choice.confirm === selected()?.name}>
          <div class="flex flex-wrap items-center gap-2">
            <p class="break-all" role="alert">{language.t("settings.efpProvider.agent.confirm", { name: choice.confirm })}</p>
            <Button type="button" data-action="efp-agent-cancel" onClick={clear}>{language.t("common.cancel")}</Button>
            <Button type="button" variant="danger" data-action="efp-agent-confirm" onClick={() => saved("remove")}>
              {language.t("common.delete")}
            </Button>
          </div>
        </Show>
        <Show when={library()?.issue}>
          {(issue) => <p role="alert" class="text-11-regular text-v2-state-fg-danger">{language.t(`settings.efpProvider.agent.issue.${issue()}`)}</p>}
        </Show>
        <Show when={reply().action && !library()}>
          <p role="alert" class="text-11-regular text-v2-state-fg-danger">{language.t("settings.efpProvider.agent.unknown")}</p>
        </Show>
        <Show when={library() && !library()?.issue && (reply().action === "save" || reply().action === "remove")}>
          <p role="status">{language.t(reply().action === "save" ? "settings.efpProvider.agent.saved" : "settings.efpProvider.agent.removed")}</p>
        </Show>
        <Show when={proposal()} keyed>
          {(value) => (
            <ProposalPreview
              proposal={value}
              directory={props.directory}
              labels={props.labels}
              budgetEdited={props.budgetEdited}
              transfer={() => useProposal(value)}
            />
          )}
        </Show>
        <div class="flex min-w-0 flex-col gap-1 border-t border-v2-border-border-base pt-2">
          <p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.agent.saveHint", {
            effort: language.t(`settings.efpProvider.autoEffort.${fields.effort}`),
          })}</p>
          <div class="flex flex-wrap items-end gap-2">
            <div class="min-w-0 flex-1">
              <TextField
                label={language.t("settings.efpProvider.agent.name")}
                data-action="efp-agent-name"
                autocomplete="off"
                maxLength={48}
                value={fields.name}
                validationState={fields.name && invalid() ? "invalid" : undefined}
                onChange={(text) => setFields("name", text)}
              />
            </div>
            <Button type="button" data-action="efp-agent-save" disabled={!library() || !check() || invalid() || full()} onClick={save}>
              {language.t("settings.efpProvider.agent.save")}
            </Button>
          </div>
          <Show when={fields.name && invalid()}>
            <p role="alert" class="text-11-regular text-v2-state-fg-danger">{language.t("settings.efpProvider.agent.issue.name")}</p>
          </Show>
          <Show when={full()}>
            <p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.agent.issue.full")}</p>
          </Show>
        </div>
      </fieldset>
    </details>
  )
}

/** Resolve the same qualified IDs that will be transferred. Unknown prices are never displayed as zero. */
function ProposalPreview(props: {
  proposal: Proposal
  directory: ProviderDirectory
  labels: ReadonlyMap<string, string>
  budgetEdited: boolean
  transfer: () => void
}) {
  const language = useLanguage()
  const value = props.proposal
  const numbers = createMemo(() => new Intl.NumberFormat(language.locale(), { maximumSignificantDigits: 17 }))
  const rows = (["decision", "worker", "review"] as const).map((role) => {
    const id = value[role] ?? (role === "review" ? value.decision : undefined)
    const model = props.directory.models.find((item) => item.id === id)
    const facts = value.facts.find((item) => item.id === id)
    return { role, id, model, facts }
  })
  const cross = new Set(rows.flatMap((row) => row.model ? [row.model.revision] : [])).size > 1
  const stale = rows.some((row) => row.id && !row.model)
  const effort = () => language.t(`settings.efpProvider.autoEffort.${value.effort}`)

  return (
    <div data-component="efp-agent-proposal" class="flex min-w-0 flex-col items-start gap-2 rounded-md bg-v2-background-background-base p-2">
      <p class="text-12-medium" role="status">{language.t("settings.efpProvider.agent.preview", { effort: effort() })}</p>
      <AgentConditions check={value} />
      <Show when={cross}>
        <p role="alert" class="text-12-medium text-v2-state-fg-danger">{language.t("settings.efpProvider.agent.cross")}</p>
      </Show>
      <For each={rows}>
        {({ role, id, facts }) => {
          const label = id && props.labels.get(id)
          const price = facts?.pricing
          return (
            <div class="max-w-full break-words" data-role={role}>
              <p class="break-all">
                {language.t(`settings.efpProvider.role.${role}`)} · {label
                  ? value[role] ? label : language.t("settings.efpProvider.routeDefault", { model: label })
                  : language.t(id ? "settings.efpProvider.routeMissing" : "settings.efpProvider.autoWorkerNone")}
              </p>
              <Show when={label}>
                <p class="text-11-regular text-v2-text-text-weak">
                  {facts?.contextLength
                    ? language.t("settings.efpProvider.catalogContext", { value: numbers().format(facts.contextLength) })
                    : language.t("settings.efpProvider.agent.noContext")}
                  {" · "}
                  {price ? language.t(props.directory.budget ? "settings.efpProvider.agent.limitRate" : "settings.efpProvider.agent.catalogRate", {
                    currency: price.currency,
                    input: numbers().format(price.inputPerMillion),
                    output: numbers().format(price.outputPerMillion),
                  }) : language.t("settings.efpProvider.agent.noPrice")}
                  <Show when={facts?.uncensored}> · {language.t("settings.efpProvider.agent.explicit")}</Show>
                </p>
              </Show>
            </div>
          )
        }}
      </For>
      <p class="text-11-regular text-v2-text-text-weak">
        {language.t(props.budgetEdited ? "settings.efpProvider.agent.budget" : "settings.efpProvider.agent.transferHint")}
      </p>
      <Button type="button" data-action="efp-agent-transfer" disabled={stale || props.budgetEdited} onClick={props.transfer}>
        {language.t("settings.efpProvider.agent.transfer", { effort: effort() })}
      </Button>
    </div>
  )
}
