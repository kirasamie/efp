import type {
  ProviderAgentApproval,
  ProviderDirectory,
  ProviderModel,
  ProviderProfile,
  ProviderRouting,
  ProviderRoutingSave,
} from "@opencode/schema/efp-desktop-provider"
import { efpDesktopEfforts, type EfpDesktopEffort } from "@opencode/schema/efp-desktop-runtime"
import { Button } from "@opencode/ui/button"
import { batch, createMemo, createSignal, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { AgentConditions, type createAgentProfileEditor, EfpAgentProfiles } from "./efp-agent-profiles"
import { type createProviderBudgetDraft, EfpProviderBudget } from "./efp-provider-budget"
import { hasVeniceTemplate } from "./efp-provider-presets"

const roles = ["decision", "worker", "review"] as const
type Role = (typeof roles)[number]
type Selection = { approval: ProviderAgentApproval; before: ProviderRouting }

/** Resolve only model IDs belonging to the exact saved profile, even when API catalogs overlap. */
function assignments(directory: ProviderDirectory, profile: ProviderProfile | null) {
  const models = directory.models.filter((model) => model.revision === profile?.revision)
  const map = (field: "autoModels" | "autoWorkerModels") =>
    Object.fromEntries(efpDesktopEfforts.flatMap((effort) => {
      const match = models.find((model) => model.modelId === profile?.[field]?.[effort])
      return match ? [[effort, match.id]] : []
    }))
  return { decision: map("autoModels"), worker: map("autoWorkerModels") }
}

/** Preview inherited roles without implicitly delegating to a different API after switching Decision. */
function inherited(directory: ProviderDirectory, draft: ProviderRouting, role: Role, effort: EfpDesktopEffort) {
  const original = directory.defaults.decision[effort]
  if (role === "decision") return original
  const decision = draft.decision[effort] ?? original
  if (role === "review") return directory.defaults.review[effort] ?? decision
  if (decision === original) return directory.defaults.worker[effort]
  const model = directory.models.find((item) => item.id === decision)
  const profile = directory.profiles.find((item) => item.revision === model?.revision)
  if (!profile || profile.autoModels?.[effort] !== model?.modelId) return
  return directory.models.find((item) =>
    item.revision === profile.revision && item.modelId === profile.autoWorkerModels?.[effort]
  )?.id
}

/** A directory revision owns a routing draft. Editing a connection never applies this draft. */
export function EfpProviderRouting(props: {
  directory: ProviderDirectory
  agents?: ReturnType<typeof createAgentProfileEditor>
  budget: ReturnType<typeof createProviderBudgetDraft>
  selected: ProviderProfile | null
  catalog: readonly ProviderModel[]
  disabled: boolean
  onRefresh: () => void
  onEdit: () => void
  onApply: (changes: Omit<ProviderRoutingSave, "expectedRevision">) => void
}) {
  const language = useLanguage()
  const directory = props.directory
  const [draft, setDraft] = createSignal(directory.routing)
  const [checks, setChecks] = createSignal<Partial<Record<EfpDesktopEffort, Selection | null>>>({})
  const active = createMemo(() => efpDesktopEfforts.flatMap((effort) => {
    const selection = checks()[effort]
    return selection ? [selection.approval] : []
  }))
  const budget = props.budget
  const saved = createMemo(() => assignments(directory, props.selected))
  const template = createMemo<ProviderRouting | undefined>(() => {
    if (!hasVeniceTemplate(props.selected)) return
    const { decision, worker } = saved()
    if (!efpDesktopEfforts.every((effort) => decision[effort]) || !worker.standard || !worker.high) return
    return { decision, worker, review: {} }
  })
  const applied = (value: ProviderRouting) => roles.every((role) =>
    efpDesktopEfforts.every((effort) => directory.routing[role][effort] === value[role][effort])
  )
  const models = new Map(directory.models.map((item) => {
    const index = directory.profiles.findIndex((profile) => profile.revision === item.revision)
    return [item.id, `${index + 1} · ${item.name} · ${item.modelId}`] as const
  }))
  const configured = roles.some((role) => Object.keys(directory.routing[role]).length > 0)
  const missing = (id?: string) => !!id && !models.has(id)
  const stale = () => roles.some((role) => efpDesktopEfforts.some((effort) => missing(draft()[role][effort])))
  const orphan = () => efpDesktopEfforts.some((effort) =>
    !draft().decision[effort] && !directory.defaults.decision[effort] && (draft().worker[effort] || draft().review[effort])
  )

  /** Count the persisted UTF-8 envelope, including the UUID and any policy retained by a routing-only save. */
  function oversized(routing: ProviderRouting, policy: ProviderDirectory["budget"] | null = directory.budget) {
    const record = JSON.stringify({ generation: "0".repeat(36), routing, budget: policy ?? undefined })
    return new TextEncoder().encode(record).byteLength > 8192
  }

  const tooLarge = createMemo(() => !budget.review().issue && oversized(draft(), budget.review().value))
  const conflict = () => active().length > 0 && budget.review().edited
  const blocked = () => props.disabled || stale() || orphan() || budget.stale() || !!budget.review().issue || tooLarge() || conflict()

  function apply() {
    if (blocked()) return
    const value = budget.review().value
    props.onApply({
      routing: draft(),
      ...(value !== undefined && { budget: value }),
      ...(active().length > 0 && { checks: active() }),
    })
  }

  /** An explicit edit releases only the checks for levels whose role assignments changed. */
  function edit(value: ProviderRouting, approval?: ProviderAgentApproval) {
    const next = { ...checks() }
    for (const effort of efpDesktopEfforts) {
      if (next[effort] && roles.some((role) => value[role][effort] !== draft()[role][effort])) next[effort] = null
    }
    if (approval) next[approval.effort] = { approval, before: checks()[approval.effort]?.before ?? draft() }
    batch(() => {
      props.onEdit()
      setDraft(value)
      setChecks(next)
    })
  }

  /** Restore only levels still owned by proposals, retaining independent manual changes and budget edits. */
  function undoProposals() {
    const value = draft()
    const next = { decision: { ...value.decision }, worker: { ...value.worker }, review: { ...value.review } }
    const selections = { ...checks() }
    for (const { effort } of active()) {
      const saved = selections[effort]
      if (!saved) continue
      for (const role of roles) {
        const id = saved.before[role][effort]
        if (id) next[role][effort] = id
        else delete next[role][effort]
      }
      delete selections[effort]
    }
    batch(() => {
      props.onEdit()
      setDraft(next)
      setChecks(selections)
    })
  }

  function change(role: Role, effort: EfpDesktopEffort, id: string) {
    const values = { ...draft()[role] }
    if (id) values[effort] = id
    else delete values[effort]
    edit({ ...draft(), [role]: values })
  }

  function fallback(role: Role, effort: EfpDesktopEffort) {
    const id = inherited(directory, draft(), role, effort)
    const model = id && models.get(id)
    if (model) return language.t("settings.efpProvider.routeDefault", { model })
    return language.t(role === "worker" ? "settings.efpProvider.autoWorkerNone" : "settings.efpProvider.autoUnavailable")
  }

  return (
    <Show when={directory.models.length || configured || directory.budget || directory.spending?.length || budget.review().edited || props.agents}>
      <fieldset
        class="mt-4 flex min-w-0 flex-col gap-3 border-t border-v2-border-border-base pt-4"
        disabled={props.disabled}
        data-component="efp-provider-routing"
      >
        <legend class="text-12-medium text-v2-text-text-base">{language.t("settings.efpProvider.routing")}</legend>
        <p class="text-12-regular text-v2-text-text-weak">{language.t("settings.efpProvider.routingHint")}</p>
        <Show when={props.agents}>
          {(editor) => (
            <EfpAgentProfiles
              editor={editor()}
              directory={directory}
              routing={draft()}
              labels={models}
              disabled={props.disabled || budget.stale()}
              budgetEdited={budget.review().edited}
              onTransfer={edit}
            />
          )}
        </Show>
        <Show when={template()}>
          {(value) => (
            <div class="flex flex-col items-start gap-1 text-11-regular text-v2-text-text-base">
              <Show when={!applied(value())} fallback={<p>{language.t("settings.efpProvider.veniceApplied")}</p>}>
                <p>{language.t("settings.efpProvider.veniceOverrideHint")}</p>
                <Button
                  type="button"
                  data-action="efp-routing-venice"
                  disabled={budget.stale() || !!budget.review().issue || budget.review().edited || oversized(value())}
                  onClick={() => props.onApply({ routing: value() })}
                >
                  {language.t("settings.efpProvider.veniceOverride")}
                </Button>
                <Show when={budget.review().edited || (!budget.review().issue && oversized(value()))}>
                  <p>{language.t(budget.review().edited ? "settings.efpProvider.budgetTemplate" : "settings.efpProvider.budgetSize")}</p>
                </Show>
              </Show>
            </div>
          )}
        </Show>
        <div class="flex flex-wrap gap-2">
          <Button
            type="button"
            data-action="efp-routing-from-connection"
            disabled={!Object.keys(saved().decision).length}
            onClick={() => edit({ ...saved(), review: {} })}
          >
            {language.t("settings.efpProvider.routeFromConnection")}
          </Button>
          <Button
            type="button"
            data-action="efp-routing-reset"
            onClick={() => edit({ decision: {}, worker: {}, review: {} })}
          >
            {language.t("settings.efpProvider.routeReset")}
          </Button>
        </div>
        <For each={efpDesktopEfforts}>
          {(effort) => (
            <div class="grid gap-2 sm:grid-cols-3">
              <For each={roles}>
                {(role) => {
                  const value = () => draft()[role][effort]
                  const caption = () => models.get(value() ?? inherited(directory, draft(), role, effort) ?? "")
                  return (
                    <label class="flex min-w-0 flex-col gap-1 text-12-medium text-v2-text-text-base">
                      {language.t(`settings.efpProvider.autoEffort.${effort}`)} · {language.t(`settings.efpProvider.role.${role}`)}
                      <select
                        class="min-h-8 truncate rounded-md border border-v2-border-border-base bg-v2-background-background-base px-2"
                        data-action={`efp-routing-${role}-${effort}`}
                        title={caption()}
                        aria-invalid={missing(value())}
                        onChange={(event) => change(role, effort, event.currentTarget.value)}
                      >
                        <option value="" selected={!value()}>{fallback(role, effort)}</option>
                        <Show when={missing(value())}>
                          <option disabled selected value={value()}>{language.t("settings.efpProvider.routeMissing")}</option>
                        </Show>
                        <For each={directory.models}>
                          {(model) => <option value={model.id} selected={model.id === value()}>{models.get(model.id)}</option>}
                        </For>
                      </select>
                      <Show when={caption()}>
                        {(model) => <span class="break-all text-11-regular text-v2-text-text-weak">{model()}</span>}
                      </Show>
                    </label>
                  )
                }}
              </For>
              <Show when={checks()[effort] !== undefined}>
                <p class="flex flex-col text-11-regular text-v2-text-text-base sm:col-span-3" role="status">
                  {language.t(checks()[effort] ? "settings.efpProvider.agent.checked" : "settings.efpProvider.agent.manual", {
                    effort: language.t(`settings.efpProvider.autoEffort.${effort}`),
                  })}
                  <Show when={checks()[effort]?.approval}>{(approval) => <AgentConditions check={approval()} />}</Show>
                </p>
              </Show>
            </div>
          )}
        </For>
        <Show when={stale() || orphan()}>
          <p role="alert" class="text-11-regular text-v2-state-fg-danger">
            {language.t(stale() ? "settings.efpProvider.routeStale" : "settings.efpProvider.routeRequiresDecision")}
          </p>
        </Show>
        <p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.routingNotice")}</p>
        <EfpProviderBudget
          editor={budget}
          directory={directory}
          labels={models}
          selected={props.selected}
          catalog={props.catalog}
          onRefresh={props.onRefresh}
        />
        <Show when={tooLarge()}>
          <p role="alert" class="text-11-regular text-v2-state-fg-danger">{language.t("settings.efpProvider.budgetSize")}</p>
        </Show>
        <Show when={conflict()}>
          <p role="alert" class="text-11-regular text-v2-state-fg-danger">{language.t("settings.efpProvider.agent.budgetConflict")}</p>
        </Show>
        <div class="flex flex-wrap gap-2">
          <Button
            type="button"
            data-action="efp-routing-apply"
            disabled={blocked()}
            onClick={apply}
          >
            {language.t(budget.review().edited ? "settings.efpProvider.budgetApply" : "settings.efpProvider.routeApply")}
          </Button>
          <Show when={active().length}>
            <Button type="button" variant="ghost" data-action="efp-agent-undo" onClick={undoProposals}>
              {language.t("settings.efpProvider.agent.undo")}
            </Button>
          </Show>
        </div>
      </fieldset>
    </Show>
  )
}
