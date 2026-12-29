import {
  isLocalProviderUrl,
  ProviderFailure,
  type ProviderCatalogSnapshot,
  type ProviderDirectory,
  type ProviderModel,
  type ProviderProfile,
  type ProviderRoutingSave,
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
import { batch, createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { Platform } from "@/runtime/platform/platform"
import {
  shouldActivateProviderConnection,
  type ProviderConnectionEvent,
  type ProviderConnectionState,
} from "@/runtime/platform/efp-provider-connection"
import { transitionProviderSettings, type ProviderSettingsState } from "./efp-provider-machine"
import { acceptProviderCatalogSnapshot, selectProviderCatalogModels, type LiveProviderCatalog } from "./efp-catalog-view"
import { initializeAutoSettings } from "./efp-auto-setup"
import { venice } from "./efp-provider-presets"
import { EfpProviderMedia } from "./efp-provider-media"
import { createAgentProfileEditor } from "./efp-agent-profiles"
import { createProviderBudgetDraft } from "./efp-provider-budget"
import { EfpProviderRouting } from "./efp-provider-routing"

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
  "calibration-no-match": "settings.efpProvider.error.calibrationNoMatch",
  unavailable: "settings.efpProvider.error.request",
  "stale-profile": "settings.efpProvider.error.stale",
} as const satisfies Record<ProviderFailure, string>

const isModelId = Schema.is(EfpDesktopModelId)

const decodeFailure = Schema.decodeUnknownOption(ProviderFailure)

const decodeFailureEnvelope = Schema.decodeUnknownOption(Schema.Struct({ code: ProviderFailure }))

/** Reads the typed failure sent across provider IPC. */
function providerFailure(cause: unknown) {
  return Option.getOrUndefined(decodeFailure(cause)) ?? Option.getOrUndefined(decodeFailureEnvelope(cause))?.code
}

/** Edits one connection at a time while activating the combined runtime for chat. */
export function EfpProviderSettings(props: {
  api: NonNullable<Platform["efpProvider"]>
  onConnectionChange?: (event: ProviderConnectionEvent) => void
  connectionState?: () => ProviderConnectionState
}) {
  const language = useLanguage()
  const heading = createUniqueId()
  const catalogList = createUniqueId()
  const [directory, setDirectory] = createSignal<ProviderDirectory>()
  let runtime: ProviderProfile | null = null
  const [profile, setProfile] = createSignal<ProviderProfile | null>(null)
  const [name, setName] = createSignal("")
  const [baseUrl, setBaseUrl] = createSignal("")
  const [key, setKey] = createSignal("")
  const [assignmentMode, setAssignmentMode] = createSignal<"automatic" | "manual">("automatic")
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

  const [liveCatalog, setLiveCatalog] = createSignal<LiveProviderCatalog>()
  const [snapshot, setSnapshot] = createSignal<ProviderCatalogSnapshot>()
  const [snapshotCheckedAt, setSnapshotCheckedAt] = createSignal(0)
  const [invalidRevision, setInvalidRevision] = createSignal<string>()
  const [staleDirectory, setStaleDirectory] = createSignal<string>()
  const [actionState, setActionState] = createSignal<ProviderSettingsState>({ type: "idle" })

  const dispatch = (event: Parameters<typeof transitionProviderSettings>[1]) =>
    setActionState((current) => transitionProviderSettings(current, event))

  const budget = createProviderBudgetDraft(directory, () => dispatch({ type: "reset" }))
  const agents = createAgentProfileEditor((input, receive) => {
    // Share the settings action lock with connection edits, calibration and routing saves.
    void perform(async (attempt) => {
      const current = directory()
      const request = props.api.agentProfiles
      if (!current || current.revision !== input.expectedRevision || !request || invalidated()) return

      const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)])
      const expired = new Promise<undefined>((resolve) => deadline.addEventListener("abort", () => resolve(undefined), { once: true }))
      const result = await Promise.race([request(input).catch(providerFailure), expired])
      const state = actionState()
      if (state.type !== "pending" || state.attempt !== attempt || directory() !== current || invalidated()) return
      if (result === "stale-profile") {
        setStaleDirectory(current.revision)
        return
      }
      if (typeof result === "string") throw result
      receive(result)
    })
  })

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
  const noMatch = createMemo(() => failure() === errorKeys["calibration-no-match"])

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

  const savedEndpoint = () => {
    const saved = profile()

    return !!saved && saved.baseUrl === URL.parse(baseUrl().trim())?.href.replace(/\/+$/, "")
  }

  const canRetainKey = () => savedEndpoint() && profile()?.hasKey === true
  const invalidated = () => invalidRevision() !== undefined && profile()?.revision === invalidRevision()
  const mediaEndpoint = () => baseUrl().trim() === venice.endpoint

  const otherMediaConnection = () => savedEndpoint() && !invalidated() && profile()?.baseUrl !== venice.endpoint &&
    directory()?.profiles.some((item) => item.baseUrl === venice.endpoint && item.hasKey)

  const currentSnapshot = () => {
    const saved = snapshot()

    return !invalidated() && savedEndpoint() && saved?.revision === profile()?.revision ? saved : undefined
  }

  const models = () => selectProviderCatalogModels(
    savedEndpoint() ? profile()?.revision : undefined, liveCatalog(), snapshot(), invalidRevision(),
  )

  const manual = () => assignmentMode() === "manual"
  const savedAutomatic = () => savedEndpoint() && profile()?.assignmentMode === "automatic" ? profile() : undefined

  const catalogFocus = () => {
    if (manual()) return model().trim()
    const assigned = savedAutomatic()?.autoModels

    return assigned?.standard ?? assigned?.low ?? assigned?.high
  }

  const startsAutoSetup = () => !manual() && (!savedAutomatic() || Boolean(key().trim()))

  /** Fill only an unsaved draft, without reusing a credential typed for another API. */
  function fillVenice() {
    if (busy() || invalidated() || (profile() && profile()?.baseUrl !== venice.endpoint)) return
    setKey("")
    setName(venice.name)
    setBaseUrl(venice.endpoint)
    setAssignmentMode("manual")
    setModel(venice.decision.high)
    setApprovedModels([venice.decision.low, venice.decision.standard].join("\n"))
    setAutoModels(venice.decision)
    setAutoWorkerModels(venice.worker)
    setLiveCatalog(undefined)
    dispatch({ type: "reset" })
  }

  // Reads only local cache data. Changing connections cancels the previous revision's reads.
  createEffect(() => {
    const revision = profile()?.revision
    // Both a successful refresh and a completed batch with no matches can save fresh catalog facts.
    liveCatalog()
    noMatch()
    const readSnapshot = props.api.catalogSnapshot

    if (!revision || invalidated() || !readSnapshot) return

    const controller = new AbortController()

    const read = () => {
      void readSnapshot(revision, controller.signal).then((value) => {
        if (controller.signal.aborted) return
        setSnapshotCheckedAt(Date.now())

        if (value?.revision === revision) {
          setSnapshot((previous) => acceptProviderCatalogSnapshot(previous, value))
        }
      }, (error) => {
        if (!controller.signal.aborted && providerFailure(error) === "stale-profile") setInvalidRevision(revision)
        // The explicit catalog action remains available if a local cache read fails.
      })
    }

    read()
    const timer = setInterval(read, 30_000)
    onCleanup(() => {
      clearInterval(timer)
      controller.abort()
    })
  })

  /** Serializes settings actions and discards completions after the settings screen is disposed. */
  async function perform(action: (attempt: symbol) => Promise<void>) {
    if (actionState().type !== "idle") return

    const attempt = Symbol()
    dispatch({ type: "start", attempt })

    try {
      await action(attempt)
      dispatch({ type: "finish", attempt })
    } catch (error) {
      const code = providerFailure(error)

      dispatch({ type: "finish", attempt, failure: code ?? "request-failed" })
    }
  }

  /** Clear all connection-scoped inputs together before exposing a different profile. */
  function selectProfile(value: ProviderProfile | null) {
    batch(() => {
      setKey("")
      setLiveCatalog(undefined)
      setSnapshot(undefined)
      setSnapshotCheckedAt(0)
      setInvalidRevision(undefined)
      applyProfile(value)
      dispatch({ type: "reset" })
    })
  }

  /** Updates only public profile fields in the settings UI. */
  function applyProfile(value: ProviderProfile | null) {
    setProfile(value)
    setName(value?.name ?? "")
    setBaseUrl(value?.baseUrl ?? "")
    setAssignmentMode(value ? value.assignmentMode ?? "manual" : "automatic")
    const editable = value?.assignmentMode === "automatic" ? value.manualDraft : value
    setModel(editable?.modelId ?? "")
    setApprovedModels((editable?.modelIds ?? []).join("\n"))
    setAutoModels(editable?.autoModels ?? {})
    setAutoWorkerModels(editable?.autoWorkerModels ?? {})
  }

  /** Loads catalog entries for the saved revision without probing generation. */
  async function loadCatalog(revision: string, attempt: symbol) {
    const result = await props.api.catalog(revision, lifetime.signal)

    if (lifetime.signal.aborted || profile()?.revision !== revision) return

    setLiveCatalog({
      revision,
      successfulSequence: result.catalogSequence ?? currentSnapshot()?.successfulSequence ?? null,
      models: result.models,
    })
    dispatch({ type: "report", attempt, status: result.models.length ? "catalogLoaded" : "catalogEmpty" })
  }

  /** Applies a fresh server-calculated profile only to the same settings action. */
  async function configureAutomatic(revision: string, attempt: symbol, calibrate?: boolean | "continue") {
    const result = await props.api.configureAuto(revision, lifetime.signal, calibrate)

    if (lifetime.signal.aborted || profile()?.revision !== revision) return result.profile

    setProfile(result.profile)
    setLiveCatalog({
      revision: result.profile.revision,
      successfulSequence: result.catalogSequence ?? currentSnapshot()?.successfulSequence ?? null,
      models: result.models,
    })
    dispatch({ type: "report", attempt, status: "saved" })

    return result.profile
  }

  /** A connection refresh may replace the routing panel, but only a routing save commits budget edits. */
  function installDirectory(next: ProviderDirectory | undefined, connectionEdit = false) {
    const preserve = connectionEdit && budget.review().edited
    batch(() => {
      setDirectory(next)
      budget.sync(preserve)
    })
  }

  /** Serialize a read-only spending refresh with connection edits and keep the original write revision. */
  function refreshSpending() {
    void perform(async () => {
      const current = directory()
      if (!current || !props.api.directory) return
      const fresh = await props.api.directory()
      if (!lifetime.signal.aborted && directory() === current) budget.spending(fresh)
    })
  }

  /** The edited connection revision is not the revision of the combined service snapshot. */
  async function activateConnection(current: ProviderProfile | null, retry: boolean, updated?: ProviderDirectory) {
    try {
      const after = props.api.directory ? await props.api.read() : current

      if (!after) throw { code: "not-configured" }

      if (props.api.directory && !lifetime.signal.aborted) {
        const fresh = updated ?? await props.api.directory()

        if (!lifetime.signal.aborted) installDirectory(fresh, updated === undefined)
      }

      if (shouldActivateProviderConnection(runtime, after, retry)) {
        props.onConnectionChange?.({ type: "activating" })
        await props.api.activate?.(after.revision)
      }

      runtime = after
      props.onConnectionChange?.({ type: "applied", profile: after })
    } catch (error) {
      props.onConnectionChange?.({ type: "failed" })
      throw error
    }
  }

  /** Apply only explicit routing and budget edits, independently of connection drafts. */
  function applyRouting(expectedRevision: string, changes: Omit<ProviderRoutingSave, "expectedRevision">) {
    void perform(async (attempt) => {
      if (!props.api.saveRouting) return
      const retry = props.connectionState?.() === "failed"
      const updated = await props.api.saveRouting({ ...changes, expectedRevision })
      props.onConnectionChange?.({ type: "activating" })
      await activateConnection(null, retry, updated)
      dispatch({ type: "report", attempt, status: "saved" })
    })
  }

  onMount(
    () =>
      void perform(async () => {
        const [current, saved] = await Promise.all([props.api.read(), props.api.directory?.()])

        if (lifetime.signal.aborted) return
        runtime = current
        installDirectory(saved)
        selectProfile(saved ? saved.profiles[0] ?? null : current)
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

          if (busy() || invalidated() || (props.api.directory && !directory())) return
          const submittedKey = key().trim()
          setKey("")
          const mode = assignmentMode()
          const decision = approvedAssignments(autoModels())
          const previous = profile()
          const firstAutoSetup = mode === "automatic" && (!savedAutomatic() || Boolean(submittedKey))
          const discover = !!submittedKey || !savedEndpoint()
          const retry = props.connectionState?.() === "failed"
          void perform(async (attempt) => {
            const connection = {
              kind: "custom",
              expectedRevision: previous?.revision ?? null,
              name: name().trim() || URL.parse(baseUrl().trim())?.hostname.slice(0, 120) || "",
              baseUrl: baseUrl().trim(),
              assignmentMode: mode,
              modelId: mode === "manual" ? model().trim() || null : null,
              key: submittedKey || null,
            } as const

            const saved = await props.api.save(
              mode === "manual"
                ? {
                    ...connection,
                    modelIds: modelIds(),
                    autoModels: decision,
                    autoWorkerModels: approvedAssignments(autoWorkerModels(), decision),
                  }
                : connection,
            )

            props.onConnectionChange?.({ type: "activating" })
            let current = saved

            try {
              if (lifetime.signal.aborted) return
              applyProfile(saved)

              dispatch({ type: "report", attempt, status: "saved" })

              if (firstAutoSetup) {
                await initializeAutoSettings({
                  initial: saved,
                  signal: lifetime.signal,
                  calibrate: (revision, batch) => configureAutomatic(revision, attempt, batch),
                  onSaved: (profile) => { current = profile },
                  isEmptyBatch: (error) => providerFailure(error) === "calibration-no-match",
                })
              } else if (mode === "automatic") current = await configureAutomatic(saved.revision, attempt)
              else if (discover && !saved.modelId) await loadCatalog(saved.revision, attempt)
            } finally {
              await activateConnection(current, retry)
            }
          })
        }}
      >
        <fieldset class="flex min-w-0 flex-col gap-3" disabled={busy() || (!!props.api.directory && !directory())}>
          <Show when={directory()}>
            {(saved) => (
              <div class="flex flex-wrap items-end gap-2">
                <label class="flex min-w-0 flex-1 flex-col gap-1 text-12-medium text-v2-text-text-base">
                  {language.t("settings.efpProvider.connection")}
                  <select
                    class="min-h-8 truncate rounded-md border border-v2-border-border-base bg-v2-background-background-base px-2"
                    data-action="efp-provider-select"
                    disabled={!saved().profiles.length}
                    onChange={(event) => {
                      const revision = event.currentTarget.value
                      const selected = saved().profiles.find((item) => item.revision === revision)

                      if (selected) selectProfile(selected)
                    }}
                  >
                    <option value="" disabled selected={!profile()}>{language.t("settings.efpProvider.newConnection")}</option>
                    <For each={saved().profiles}>
                      {(item, index) => (
                        <option value={item.revision} selected={profile()?.revision === item.revision}>
                          {index() + 1} · {item.name} · {URL.parse(item.baseUrl)?.host}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
                <Button
                  type="button"
                  data-action="efp-provider-add"
                  disabled={!profile() || saved().profiles.length >= 4}
                  onClick={() => selectProfile(null)}
                >
                  {language.t("settings.efpProvider.addConnection")}
                </Button>
              </div>
            )}
          </Show>
          <Show when={!invalidated() && (!profile() || profile()?.baseUrl === venice.endpoint)}>
            <div class="flex flex-col items-start gap-1">
              <Button type="button" data-action="efp-provider-venice" onClick={fillVenice}>
                {language.t("settings.efpProvider.venicePreset")}
              </Button>
              <p class="text-11-regular text-v2-text-text-weak">
                {language.t("settings.efpProvider.veniceHint")}
              </p>
            </div>
          </Show>
          <TextField
            data-action="efp-provider-address"
            label={language.t("settings.efpProvider.address")}
            description={language.t("settings.efpProvider.addressHint")}
            type="url"
            value={baseUrl()}
            onChange={(value) => {
              setBaseUrl(value)
              setModel("")
              setApprovedModels("")
              setAutoModels({})
              setAutoWorkerModels({})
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
            required={!canRetainKey() && !isLocalProviderUrl(baseUrl())}
          />
          <Show when={mediaEndpoint() && !invalidated()}>
            <EfpProviderMedia ready={canRetainKey()} />
          </Show>
          <Show when={otherMediaConnection()}>
            <p class="text-12-medium text-v2-text-text-base" data-component="efp-provider-media-linked">
              {language.t("settings.efpProvider.mediaLinked")}
            </p>
          </Show>
          <TextField
            data-action="efp-provider-name"
            label={language.t("settings.efpProvider.name")}
            value={name()}
            onChange={setName}
          />
          <label class="flex items-center gap-2 text-12-medium text-v2-text-text-base">
            <input
              type="checkbox"
              data-action="efp-provider-manual"
              checked={manual()}
              onChange={(event) => {
                setAssignmentMode(event.currentTarget.checked ? "manual" : "automatic")
                dispatch({ type: "reset" })
              }}
            />
            {language.t("settings.efpProvider.configureManually")}
          </label>
          <Show when={manual()} fallback={
            <div class="flex flex-col gap-2 text-12-regular text-v2-text-text-weak" data-component="efp-provider-auto-summary">
              <p>{language.t("settings.efpProvider.automaticHint")}</p>
                <Show when={!invalidated() && savedAutomatic()}>
                {(saved) => (
                  <dl class="grid gap-2 sm:grid-cols-3">
                    <For each={efpDesktopEfforts}>
                      {(effort) => (
                        <div class="min-w-0">
                          <dt class="text-12-medium text-v2-text-text-base">{language.t(`settings.efpProvider.autoEffort.${effort}`)}</dt>
                          <dd class="break-all">{saved().autoModels?.[effort] ?? language.t("settings.efpProvider.autoUnavailable")}</dd>
                          <Show when={saved().autoWorkerModels?.[effort]}>
                            {(worker) => <dd class="break-all">{language.t("settings.efpProvider.workerAssignment", { model: worker() })}</dd>}
                          </Show>
                        </div>
                      )}
                    </For>
                  </dl>
                )}
              </Show>
            </div>
          }>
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
          <details class="text-12-regular text-v2-text-text-weak">
            <summary class="cursor-pointer">{language.t("settings.efpProvider.advanced")}</summary>
            <div class="mt-3 flex flex-col gap-3">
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
            </div>
          </details>
          </Show>
          <datalist id={catalogList}>
            <For each={models()}>{(item) => <option value={item.id} />}</For>
          </datalist>
          <Show when={models().length}>
            <ProviderCatalogPreview models={models()} focus={catalogFocus()} />
          </Show>
          <Show when={currentSnapshot()}>
            {(cached) => <ProviderCatalogStatus snapshot={cached()} checkedAt={snapshotCheckedAt()} />}
          </Show>
          <Show when={invalidated()}>
            <p class="text-11-regular text-v2-state-fg-danger" role="alert">
              {language.t("settings.efpProvider.catalogRevisionChanged")}
            </p>
          </Show>
          <Show when={startsAutoSetup()}>
            <p class="text-11-regular text-v2-text-text-weak">{language.t("settings.efpProvider.initialAutoNotice")}</p>
          </Show>
          <div class="flex flex-wrap gap-2">
            <Button type="submit" data-action="efp-provider-save" disabled={invalidated()}>
              {language.t(startsAutoSetup() ? "settings.efpProvider.saveAndTest" : "settings.efpProvider.save")}
            </Button>
            <Button
              type="button"
              data-action="efp-provider-catalog"
              disabled={invalidated() || !savedEndpoint() || (!manual() && !savedAutomatic())}
              onClick={() =>
                void perform(async (attempt) => {
                  const previous = profile()

                  if (!previous) return
                  const retry = props.connectionState?.() === "failed"

                  if (manual()) {
                    await loadCatalog(previous.revision, attempt)

                    if (retry) await activateConnection(previous, true)

                    return
                  }

                  const current = await configureAutomatic(previous.revision, attempt)

                  if (previous.revision !== current.revision || retry) await activateConnection(current, retry)
                })
              }
            >
              {language.t("settings.efpProvider.catalog")}
            </Button>
            <Show when={!manual()}>
              <Button
                type="button"
                data-action="efp-provider-calibrate"
                disabled={invalidated() || !savedEndpoint() || !savedAutomatic()}
                onClick={() => void perform(async (attempt) => {
                  const previous = profile()

                  if (!previous) return
                  const current = await configureAutomatic(previous.revision, attempt, true)

                  if (previous.revision !== current.revision || props.connectionState?.() === "failed")
                    await activateConnection(current, props.connectionState?.() === "failed")
                })}
              >
                {language.t("settings.efpProvider.calibrate")}
              </Button>
            </Show>
            <Button
              type="button"
              data-action="efp-provider-probe"
              disabled={invalidated() || !manual() || !savedEndpoint() || !model().trim()}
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
          <p class="text-11-regular text-v2-text-text-muted">
            {language.t(manual() ? "settings.efpProvider.probeNotice" : "settings.efpProvider.calibrateNotice")}
          </p>
        </fieldset>
      </form>
      {/* Enter in a rate field must never submit the connection form. */}
      <Show when={props.api.saveRouting && directory()} keyed>
        {(saved) => (
          <EfpProviderRouting
            directory={saved}
            agents={props.api.agentProfiles && agents}
            budget={budget}
            selected={savedEndpoint() && !invalidated() ? profile() : null}
            catalog={models()}
            disabled={busy() || invalidated() || staleDirectory() === saved.revision}
            onRefresh={refreshSpending}
            onEdit={() => dispatch({ type: "reset" })}
            onApply={(changes) => applyRouting(saved.revision, changes)}
          />
        )}
      </Show>
      <Show when={staleDirectory() && staleDirectory() === directory()?.revision}>
        <p role="alert" class="mt-2 text-12-regular text-v2-state-fg-danger">
          {language.t("settings.efpProvider.error.stale")}
        </p>
      </Show>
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
    </section>
  )
}

/** Allows inspection without changing the model, adding an assignment or running a probe. */
function ProviderCatalogPreview(props: { models: readonly ProviderModel[]; focus: string | undefined }) {
  const language = useLanguage()
  const [picked, setPicked] = createSignal<string>()
  createEffect(on([() => props.focus, () => props.models], () => setPicked(undefined)))
  const selected = createMemo(() => props.models.find((item) => item.id === (picked() ?? props.focus)))

  /** Show only advertised facts, keeping small nonzero prices and the provider's currency. */
  function facts(item: ProviderModel) {
    if (item.conflicting) return language.t("settings.efpProvider.catalogConflict")
    const number = new Intl.NumberFormat(language.locale(), { maximumSignificantDigits: 17 })

    const modalities = (values: NonNullable<ProviderModel["inputModalities"]>) =>
      values.map((value) => value === "embeddings" ? value : language.t(`model.input.${value}`)).join(", ")

    const caps = item.capabilities
    const price = item.textPrice

    const details = [
      item.type,
      item.inputModalities && language.t("settings.efpProvider.catalogInput", { value: modalities(item.inputModalities) }),
      item.outputModalities && language.t("settings.efpProvider.catalogOutput", { value: modalities(item.outputModalities) }),
      caps?.tools && language.t("settings.efpProvider.catalogTools", { value: language.t(`settings.efpProvider.support.${caps.tools}`) }),
      caps?.jsonSchemaStrict && language.t("settings.efpProvider.catalogStrict", {
        value: language.t(`settings.efpProvider.support.${caps.jsonSchemaStrict}`),
      }),
      caps?.reasoningEffort && language.t("settings.efpProvider.catalogReasoning", {
        value: caps.reasoningEffortValues?.join(", ") ?? language.t(`settings.efpProvider.support.${caps.reasoningEffort}`),
      }),
      item.contextLength && language.t("settings.efpProvider.catalogContext", { value: number.format(item.contextLength) }),
      item.maxCompletionTokens && language.t("settings.efpProvider.catalogCompletion", { value: number.format(item.maxCompletionTokens) }),
      price && language.t("settings.efpProvider.catalogRate", {
        input: number.format(price.inputPerMillion),
        output: number.format(price.outputPerMillion),
        currency: price.currency ?? language.t("settings.efpProvider.catalogCurrencyUnknown"),
      }),
    ]

    return details.filter(Boolean).join(" · ") || language.t("settings.efpProvider.catalogIdOnly")
  }

  return (
    <div class="flex flex-col gap-1 text-12-regular text-v2-text-text-weak" data-component="efp-provider-catalog-preview">
      <label class="flex min-w-0 flex-col gap-1">
        {language.t("settings.efpProvider.catalogPreview")}
        <select
          class="min-h-8 truncate rounded-md border border-v2-border-border-base bg-v2-background-background-base px-2"
          onChange={(event) => setPicked(event.currentTarget.value)}
        >
          <option value="" disabled selected={!selected()}>{language.t("settings.efpProvider.catalogPick")}</option>
          <For each={props.models}>{(item) => <option value={item.id} selected={item.id === selected()?.id}>{item.id}</option>}</For>
        </select>
      </label>
      <Show when={selected()}>
        {(item) => <p class="break-words" role="status" classList={{ "text-v2-state-fg-danger": item().conflicting }}>
          {facts(item())}
        </p>}
      </Show>
    </div>
  )
}

/** Displays the last successful refresh and whether the catalog may be outdated. */
function ProviderCatalogStatus(props: { snapshot: ProviderCatalogSnapshot; checkedAt: number }) {
  const language = useLanguage()

  const format = (instant: number) => new Intl.DateTimeFormat(language.locale(), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(instant)

  const stale = () => props.snapshot.lastFailure !== null ||
    (props.snapshot.refreshedAt !== null && props.checkedAt - props.snapshot.refreshedAt >= 86_400_000)

  return (
    <div class="flex flex-col gap-1 text-11-regular text-v2-text-text-muted" data-component="efp-provider-catalog-snapshot">
      <Show
        when={props.snapshot.refreshedAt === null ? undefined : format(props.snapshot.refreshedAt)}
        fallback={<p>{language.t("settings.efpProvider.catalogNeverRefreshed")}</p>}
      >
        {(time) => (
          <>
            <p>{language.t("settings.efpProvider.catalogRefreshedAt", { time: time() })}</p>
            <Show when={stale()}>
              <p class="text-v2-text-text-weak">{language.t("settings.efpProvider.catalogStale")}</p>
            </Show>
            <Show when={props.snapshot.addedIds.length || props.snapshot.unavailableIds.length}>
              <details>
                <summary class="cursor-pointer">
                  {language.t("settings.efpProvider.catalogChanges", {
                    added: String(props.snapshot.addedIds.length),
                    unavailable: String(props.snapshot.unavailableIds.length),
                  })}
                </summary>
                <div class="mt-1 flex flex-col gap-2">
                  <ProviderCatalogChanges ids={props.snapshot.addedIds} label={language.t("settings.efpProvider.catalogAdded")} />
                  <ProviderCatalogChanges ids={props.snapshot.unavailableIds} label={language.t("settings.efpProvider.catalogUnavailable")} />
                </div>
              </details>
            </Show>
          </>
        )}
      </Show>
      <Show when={props.snapshot.lastFailure}>
        {(failure) => <p>{language.t(errorKeys[failure()])}</p>}
      </Show>
      <Show when={props.snapshot.nextAttemptAt > props.checkedAt}>
        <p>{language.t("settings.efpProvider.catalogNextAttemptAt", { time: format(props.snapshot.nextAttemptAt) })}</p>
      </Show>
    </div>
  )
}

/** Limits each expanded change list while disclosing the number of hidden IDs. */
function ProviderCatalogChanges(props: { ids: readonly string[]; label: string }) {
  const language = useLanguage()
  const limit = 20

  return (
    <Show when={props.ids.length > 0}>
      <div>
        <p class="font-medium">{props.label}</p>
        <ul class="list-disc ps-4">
          <For each={props.ids.slice(0, limit)}>{(id) => <li class="break-all">{id}</li>}</For>
        </ul>
        <Show when={props.ids.length > limit}>
          <p>{language.t("settings.efpProvider.catalogMoreChanges", { count: String(props.ids.length - limit) })}</p>
        </Show>
      </div>
    </Show>
  )
}
