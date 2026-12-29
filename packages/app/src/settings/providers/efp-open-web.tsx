import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { createSignal, createUniqueId, onCleanup, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { type ProviderSettingsState, transitionProviderSettings } from "./efp-provider-machine"

/** Open the server's own pairing window without reading or changing the Desktop connection. */
export function EfpOpenWeb(props: { centered?: boolean }) {
  const api = usePlatform().efpProvider
  const openWindow = api?.openLocalWeb?.bind(api)
  if (!openWindow) return null

  const language = useLanguage()
  const hint = createUniqueId()
  const [state, setState] = createSignal<ProviderSettingsState>({ type: "idle" })
  const dispatch = (event: Parameters<typeof transitionProviderSettings>[1]) =>
    setState((current) => transitionProviderSettings(current, event))
  const pending = () => state().type === "pending"
  const failure = () => {
    const current = state()
    return current.type === "idle" && current.failure
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    clearTimeout(timer)
    dispatch({ type: "dispose" })
  })

  /** A late IPC result can only settle its own attempt. A timeout does not cancel window creation. */
  const open = async () => {
    if (state().type !== "idle") return
    const attempt = Symbol()
    dispatch({ type: "start", attempt })
    const deadline = setTimeout(() => dispatch({ type: "finish", attempt, failure: "timeout" }), 20_000)
    timer = deadline
    try {
      await openWindow()
      dispatch({ type: "finish", attempt })
    } catch {
      dispatch({ type: "finish", attempt, failure: "request-failed" })
    } finally {
      clearTimeout(deadline)
    }
  }

  return (
    <div
      class="flex min-w-0 items-center gap-x-3 gap-y-1.5"
      classList={{ "w-full max-w-sm flex-col": !!props.centered, "flex-wrap": !props.centered }}
    >
      <Button
        type="button"
        variant="outline"
        icon={pending() ? undefined : "arrow-up-right"}
        data-action="efp-open-local-web"
        aria-describedby={hint}
        aria-busy={pending()}
        disabled={pending()}
        onClick={open}
      >
        <Show when={pending()}><Loader class="size-3 shrink-0" /></Show>
        <span aria-live="polite">
          {language.t(pending() ? "efp.web.openingLocal" : failure() ? "efp.web.retryLocal" : "efp.web.openLocal")}
        </span>
      </Button>
      <div class="min-w-0 text-12-regular text-v2-text-text-weak" classList={{ "grow basis-60": !props.centered }}>
        <p id={hint}>{language.t("efp.web.openLocalHint")}</p>
        <Show when={failure()}>
          {(reason) => (
            <p role="alert" class="mt-1 text-v2-state-fg-danger">
              {language.t(reason() === "timeout" ? "efp.web.openLocalTimeout" : "efp.web.openLocalFailure")}
            </p>
          )}
        </Show>
      </div>
    </div>
  )
}
