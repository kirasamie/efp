import {
  ProviderFailure,
  ProviderKind,
  ProviderPresets,
  type ProviderModel,
  type ProviderProfile,
} from "@opencode/schema/efp-desktop-provider"
import {
  EfpDesktopModelId,
  efpDesktopAutoEffort,
  efpDesktopEfforts,
  type EfpDesktopAutoModels,
} from "@opencode/schema/efp-desktop-runtime"
import { Option, Schema } from "effect"
import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { TextField } from "@opencode/ui/text-field"
import { createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { Platform } from "@/runtime/platform/platform"
import { transitionProviderSettings, type ProviderSettingsState } from "./efp-provider-machine"

const errorKeys = {
  "invalid-input": "settings.efpProvider.error.invalid",
  "key-required": "settings.efpProvider.error.key",
  "storage-unavailable": "settings.efpProvider.error.storage",
  "not-configured": "settings.efpProvider.error.notConfigured",
  unauthorized: "settings.efpProvider.error.unauthorized",
  "rate-limited": "settings.efpProvider.error.rateLimited",
  "catalog-unavailable": "settings.efpProvider.error.catalog",
  timeout: "settings.efpProvider.error.timeout",
  "request-failed": "settings.efpProvider.error.request",
  unavailable: "settings.efpProvider.error.request",
  "stale-profile": "settings.efpProvider.error.stale",
} as const satisfies Record<ProviderFailure, string>

const isModelId = Schema.is(EfpDesktopModelId)
const decodeKind = Schema.decodeUnknownOption(ProviderKind)
const decodeFailure = Schema.decodeUnknownOption(ProviderFailure)
const decodeFailureEnvelope = Schema.decodeUnknownOption(Schema.Struct({ code: ProviderFailure }))

/** Saves the local API profile and discovers models after saving a new credential. */
export function EfpProviderSettings(props: { api: NonNullable<Platform["efpProvider"]> }) {
  const language = useLanguage()
  const heading = createUniqueId()
  const catalogList = createUniqueId()
  const [profile, setProfile] = createSignal<ProviderProfile | null>(null)
  const [kind, setKind] = createSignal<ProviderProfile["kind"]>("custom")
  const [name, setName] = createSignal("")
  const [baseUrl, setBaseUrl] = createSignal("")
  const [key, setKey] = createSignal("")
  const [model, setModel] = createSignal("")
  const [approvedModels, setApprovedModels] = createSignal("")
  const [autoModels, setAutoModels] = createSignal<EfpDesktopAutoModels>({})
  const [autoWorkerModels, setAutoWorkerModels] = createSignal<EfpDesktopAutoModels>({})
  const autoFields = [
    {
      label: "settings.efpProvider.autoModel",
      empty: "settings.efpProvider.autoUnavailable",
      action: "efp-provider-auto",
      worker: false,
      assignments: autoModels,
      setAssignments: setAutoModels,
    },
    {
      label: "settings.efpProvider.autoWorkerModel",
      empty: "settings.efpProvider.autoWorkerNone",
      action: "efp-provider-auto-worker",
      worker: true,
      assignments: autoWorkerModels,
      setAssignments: setAutoWorkerModels,
    },
  ] as const
  const [models, setModels] = createSignal<readonly ProviderModel[]>([])
  const [actionState, setActionState] = createSignal<ProviderSettingsState>({ type: "idle" })
  const dispatch = (event: Parameters<typeof transitionProviderSettings>[1]) =>
    setActionState((current) => transitionProviderSettings(current, event))
  const busy = () => actionState().type === "pending"
  const status = () => {
    const current = actionState()
    return current.type === "disposed" ? undefined : current.status
  }
  const failure = () => {
    const current = actionState()
    return current.type !== "disposed" && current.failure ? errorKeys[current.failure] : undefined
  }
  const lifetime = new AbortController()

  const modelIds = () =>
    approvedModels()
      .split(/\r?\n/)
      .map((id) => id.trim())
      .filter(Boolean)
  const eligible = () =>
    Array.from(new Set([model().trim(), ...modelIds()].filter((id) => isModelId(id) && !efpDesktopAutoEffort(id))))

  /** Keeps assignments within the model IDs approved by the current form. */
  function approvedAssignments(
    assignments: EfpDesktopAutoModels,
    decision?: EfpDesktopAutoModels,
  ): EfpDesktopAutoModels {
    const approved = eligible()
    return Object.fromEntries(
      efpDesktopEfforts.flatMap((effort) => {
        const id = assignments[effort]
        return id !== undefined && approved.includes(id) && (!decision || decision[effort] !== undefined)
          ? [[effort, id]]
          : []
      }),
    )
  }

  const savedEndpoint = () => profile()?.kind === kind() && profile()?.baseUrl === baseUrl().trim()
  const canRetainKey = () => savedEndpoint() && profile()?.hasKey === true

  /** Serializes settings actions and discards completions after the settings screen is disposed. */
  async function perform(action: (attempt: symbol) => Promise<void>) {
    if (actionState().type !== "idle") return

    const attempt = Symbol()
    dispatch({ type: "start", attempt })
    try {
      await action(attempt)
      dispatch({ type: "finish", attempt })
    } catch (error) {
      const code =
        Option.getOrUndefined(decodeFailure(error)) ?? Option.getOrUndefined(decodeFailureEnvelope(error))?.code

      dispatch({ type: "finish", attempt, failure: code ?? "request-failed" })
    }
  }

  /** Updates only public profile fields in the settings UI. */
  function applyProfile(value: ProviderProfile) {
    setProfile(value)
    setKind(value.kind)
    setName(value.name)
    setBaseUrl(ProviderPresets[value.kind].baseUrl ?? value.baseUrl)
    setModel(value.modelId ?? "")
    setApprovedModels((value.modelIds ?? []).join("\n"))
    setAutoModels(value.autoModels ?? {})
    setAutoWorkerModels(value.autoWorkerModels ?? {})
  }

  /** Loads catalog entries for the saved revision without probing generation. */
  async function loadCatalog(revision: string, attempt: symbol) {
    const result = await props.api.catalog(revision, lifetime.signal)
    if (lifetime.signal.aborted || profile()?.revision !== revision) return

    setModels(result)
    dispatch({ type: "report", attempt, status: result.length ? "catalogLoaded" : "catalogEmpty" })
  }

  onMount(
    () =>
      void perform(async () => {
        const current = await props.api.read()

        if (current && !lifetime.signal.aborted) applyProfile(current)
      }),
  )
  onCleanup(() => {
    dispatch({ type: "dispose" })
    lifetime.abort()
  })

  return (
    <section class="settings-section" aria-labelledby={heading} data-component="efp-provider-settings">
      <h3 id={heading} class="settings-section-title">
        {language.t("settings.efpProvider.title")}
      </h3>
      <form
        aria-busy={busy()}
        onSubmit={(event) => {
          event.preventDefault()
          const submittedKey = key().trim()
          setKey("")
          const endpointChanged = !savedEndpoint()
          const decision = approvedAssignments(autoModels())
          void perform(async (attempt) => {
            const saved = await props.api.save({
              kind: kind(),
              expectedRevision: profile()?.revision ?? null,
              name: name().trim(),
              baseUrl: baseUrl().trim(),
              modelId: model().trim() || null,
              modelIds: modelIds(),
              autoModels: decision,
              autoWorkerModels: approvedAssignments(autoWorkerModels(), decision),
              key: submittedKey || null,
            })
            if (lifetime.signal.aborted) return

            applyProfile(saved)
            if (endpointChanged || submittedKey) setModels([])

            dispatch({ type: "report", attempt, status: "saved" })
            if (submittedKey) await loadCatalog(saved.revision, attempt)
          })
        }}
      >
        <fieldset class="flex min-w-0 flex-col gap-3" disabled={busy()}>
          <div class="self-start">
            <label class="flex flex-col gap-1 text-12-medium text-v2-text-text-base">
              {language.t("settings.efpProvider.preset")}
              <select
                class="min-h-8 rounded-md border border-v2-border-border-base bg-v2-background-background-base px-2"
                data-action="efp-provider-preset"
                value={kind()}
                onChange={(event) => {
                  const value = Option.getOrUndefined(decodeKind(event.currentTarget.value))
                  if (!value || value === kind() || busy()) return
                  setKind(value)
                  const preset = ProviderPresets[value]
                  setName(preset.name ?? "")
                  setBaseUrl(preset.baseUrl ?? "")
                  setModel("")
                  setApprovedModels("")
                  setAutoModels({})
                  setAutoWorkerModels({})
                  setModels([])
                  dispatch({ type: "reset" })
                  setKey("")
                }}
              >
                <For each={ProviderKind.literals}>
                  {(id) => (
                    <option value={id} selected={id === kind()}>
                      {ProviderPresets[id].name ?? language.t("settings.efpProvider.custom")}
                    </option>
                  )}
                </For>
              </select>
            </label>
          </div>
          <TextField
            data-action="efp-provider-name"
            label={language.t("settings.efpProvider.name")}
            value={name()}
            onChange={setName}
            required
          />
          <TextField
            data-action="efp-provider-address"
            label={language.t("settings.efpProvider.address")}
            type="url"
            value={baseUrl()}
            readOnly={ProviderPresets[kind()].baseUrl !== null}
            onChange={(value) => {
              setBaseUrl(value)
              setModel("")
              setApprovedModels("")
              setAutoModels({})
              setAutoWorkerModels({})
              setModels([])
              dispatch({ type: "reset" })
              setKey("")
            }}
            required
          />
          <TextField
            data-action="efp-provider-key"
            label={language.t("settings.efpProvider.key")}
            description={canRetainKey() ? language.t("settings.efpProvider.keySaved") : undefined}
            value={key()}
            onChange={setKey}
            type="password"
            autocomplete="off"
            spellcheck={false}
            required={!canRetainKey()}
          />
          <TextField
            data-action="efp-provider-model"
            label={language.t("settings.efpProvider.model")}
            value={model()}
            onChange={(value) => {
              setModel(value)
              dispatch({ type: "model-changed" })
            }}
            list={models().length ? catalogList : undefined}
            autocomplete="off"
          />
          <TextField
            data-action="efp-provider-approved-models"
            label={language.t("settings.efpProvider.approvedModels")}
            description={language.t("settings.efpProvider.approvedModelsHint")}
            placeholder={"vendor/model-a\nvendor/model-b"}
            multiline
            value={approvedModels()}
            onChange={setApprovedModels}
            maxLength={3_855}
            autocomplete="off"
            spellcheck={false}
          />
          <p class="text-12-regular text-v2-text-text-weak">{language.t("settings.efpProvider.autoHint")}</p>
          <For each={autoFields}>
            {(field) => (
              <div class="grid gap-2 sm:grid-cols-3">
                <For each={efpDesktopEfforts}>
                  {(effort) => {
                    const disabled = () => field.worker && !eligible().includes(autoModels()[effort] ?? "")
                    const selected = () => (disabled() ? undefined : field.assignments()[effort])
                    return (
                      <label class="flex min-w-0 flex-col gap-1 text-12-medium text-v2-text-text-base">
                        {language.t(field.label)} · {effort}
                        <select
                          class="min-h-8 truncate rounded-md border border-v2-border-border-base bg-v2-background-background-base px-2"
                          data-action={`${field.action}-${effort}`}
                          disabled={disabled()}
                          onChange={(event) => {
                            const id = event.currentTarget.value
                            field.setAssignments((current) => ({ ...current, [effort]: id || undefined }))
                            if (!field.worker && !id)
                              setAutoWorkerModels((current) => ({ ...current, [effort]: undefined }))
                          }}
                        >
                          <option value="" selected={!eligible().includes(selected() ?? "")}>
                            {language.t(field.empty)}
                          </option>
                          <For each={eligible()}>
                            {(id) => (
                              <option value={id} selected={id === selected()}>
                                {id}
                              </option>
                            )}
                          </For>
                        </select>
                      </label>
                    )
                  }}
                </For>
              </div>
            )}
          </For>
          <datalist id={catalogList}>
            <For each={models()}>{(item) => <option value={item.id} />}</For>
          </datalist>
          <div class="flex flex-wrap gap-2">
            <Button type="submit" data-action="efp-provider-save">
              {language.t("settings.efpProvider.save")}
            </Button>
            <Button
              type="button"
              data-action="efp-provider-catalog"
              disabled={!savedEndpoint()}
              onClick={() =>
                void perform(async (attempt) => {
                  const revision = profile()?.revision
                  if (!revision) return

                  await loadCatalog(revision, attempt)
                })
              }
            >
              {language.t("settings.efpProvider.catalog")}
            </Button>
            <Button
              type="button"
              data-action="efp-provider-probe"
              disabled={!savedEndpoint() || !model().trim()}
              onClick={() =>
                void perform(async (attempt) => {
                  const revision = profile()?.revision
                  if (!revision) return

                  await props.api.probe(revision, model().trim(), lifetime.signal)

                  dispatch({ type: "report", attempt, status: "probeDone" })
                })
              }
            >
              {language.t("settings.efpProvider.probe")}
            </Button>
          </div>
          <p class="text-11-regular text-v2-text-text-muted">{language.t("settings.efpProvider.probeNotice")}</p>
        </fieldset>
        <Show when={busy()}>
          <div class="mt-2 flex items-center gap-2 text-11-regular text-v2-text-text-muted" role="status">
            <Loader class="size-4 shrink-0" />
            {language.t("settings.efpProvider.pending")}
          </div>
        </Show>
        <Show when={status()}>
          {(result) => (
            <p class="mt-2 text-11-regular text-v2-text-text-muted" role="status">
              {language.t(`settings.efpProvider.status.${result()}`)}
            </p>
          )}
        </Show>
        <Show when={failure()}>
          {(message) => (
            <p class="mt-2 text-11-regular text-v2-state-fg-danger" role="alert">
              {language.t(message())}
            </p>
          )}
        </Show>
      </form>
    </section>
  )
}
