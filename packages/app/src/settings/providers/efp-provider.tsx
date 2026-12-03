import { ProviderFailure, type ProviderModel, type ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { Option, Schema } from "effect"
import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { TextField } from "@opencode/ui/text-field"
import { createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { Platform } from "@/runtime/platform/platform"

const polzaUrl = "https://polza.ai/api/v1"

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

type Status = "saved" | "catalogLoaded" | "catalogEmpty" | "probeDone"

const decodeFailure = Schema.decodeUnknownOption(ProviderFailure)
const decodeFailureEnvelope = Schema.decodeUnknownOption(Schema.Struct({ code: ProviderFailure }))

/** Manages the local API profile and starts network actions only on explicit requests. */
export function EfpProviderSettings(props: { api: NonNullable<Platform["efpProvider"]> }) {
  const language = useLanguage()
  const heading = createUniqueId()
  const catalogList = createUniqueId()
  const [profile, setProfile] = createSignal<ProviderProfile | null>(null)
  const [kind, setKind] = createSignal<ProviderProfile["kind"]>("polza")
  const [name, setName] = createSignal("Polza AI")
  const [baseUrl, setBaseUrl] = createSignal(polzaUrl)
  const [key, setKey] = createSignal("")
  const [model, setModel] = createSignal("")
  const [models, setModels] = createSignal<readonly ProviderModel[]>([])
  const [busy, setBusy] = createSignal(false)
  const [status, setStatus] = createSignal<Status>()
  const [failure, setFailure] = createSignal<(typeof errorKeys)[ProviderFailure]>()
  const lifetime = new AbortController()

  const savedEndpoint = () => profile()?.kind === kind() && profile()?.baseUrl === baseUrl().trim()
  const canRetainKey = () => savedEndpoint() && profile()?.hasKey === true

  /** Serializes settings actions and discards completions after the settings screen is disposed. */
  async function perform(action: () => Promise<void>) {
    if (busy() || lifetime.signal.aborted) return

    setBusy(true)
    setFailure(undefined)
    setStatus(undefined)
    try {
      await action()
    } catch (error) {
      const code =
        Option.getOrUndefined(decodeFailure(error)) ?? Option.getOrUndefined(decodeFailureEnvelope(error))?.code

      if (!lifetime.signal.aborted) setFailure(errorKeys[code ?? "request-failed"])
    } finally {
      if (!lifetime.signal.aborted) setBusy(false)
    }
  }

  /** Updates only public profile fields in the settings UI. */
  function applyProfile(value: ProviderProfile) {
    setProfile(value)
    setKind(value.kind)
    setName(value.name)
    setBaseUrl(value.baseUrl)
    setModel(value.modelId ?? "")
  }

  onMount(
    () =>
      void perform(async () => {
        const current = await props.api.read()

        if (current && !lifetime.signal.aborted) applyProfile(current)
      }),
  )
  onCleanup(() => lifetime.abort())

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
          void perform(async () => {
            const saved = await props.api.save({
              kind: kind(),
              expectedRevision: profile()?.revision ?? null,
              name: name().trim(),
              baseUrl: baseUrl().trim(),
              modelId: model().trim() || null,
              key: submittedKey || null,
            })
            if (lifetime.signal.aborted) return

            applyProfile(saved)
            if (endpointChanged || submittedKey) setModels([])

            setStatus("saved")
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
                  const value = event.currentTarget.value === "polza" ? "polza" : "custom"
                  if (value === kind() || busy()) return
                  setKind(value)
                  setName(value === "polza" ? "Polza AI" : "")
                  setBaseUrl(value === "polza" ? polzaUrl : "")
                  setModel("")
                  setModels([])
                  setStatus(undefined)
                  setKey("")
                }}
              >
                <option value="polza">Polza AI</option>
                <option value="custom">{language.t("settings.efpProvider.custom")}</option>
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
            readOnly={kind() === "polza"}
            onChange={(value) => {
              setBaseUrl(value)
              setModels([])
              setStatus(undefined)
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
              setStatus((current) => (current === "probeDone" ? undefined : current))
            }}
            list={models().length ? catalogList : undefined}
            autocomplete="off"
          />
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
                void perform(async () => {
                  const revision = profile()?.revision
                  if (!revision) return

                  const result = await props.api.catalog(revision, lifetime.signal)
                  if (lifetime.signal.aborted) return

                  setModels(result)
                  setStatus(result.length ? "catalogLoaded" : "catalogEmpty")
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
                void perform(async () => {
                  const revision = profile()?.revision
                  if (!revision) return

                  await props.api.probe(revision, model().trim(), lifetime.signal)

                  if (!lifetime.signal.aborted) setStatus("probeDone")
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
