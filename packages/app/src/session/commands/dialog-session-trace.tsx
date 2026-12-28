import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { Schema } from "effect"
import { EfpSessionTracePage, type EfpSessionTraceEvent } from "@opencode/schema/efp-session-trace"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { startTrace, traceView, transitionTrace, type TraceEvent } from "./trace-machine"

const decode = Schema.decodeUnknownSync(EfpSessionTracePage)

/** Read sanitized events on demand from the current built-in server, without re-running the session. */
export function DialogSessionTrace(props: { current: () => string | undefined }) {
  const language = useLanguage()
  const dialog = useDialog()
  const sdk = useServerSDK()
  const sessionID = props.current()

  if (!sessionID) return void dialog.close()

  const [state, setState] = createSignal(startTrace())
  const view = createMemo(() => traceView(state()))
  const dispatch = (event: TraceEvent) => setState((previous) => transitionTrace(previous, event))
  onCleanup(() => dispatch({ type: "disposed" }))
  createEffect(() => {
    if (dialog.closing || props.current() !== sessionID) {
      dispatch({ type: "disposed" })

      if (!dialog.closing) dialog.close()

      return
    }

    const request = view().request

    if (!request) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
    void sdk.api.experimental.session.efpTrace({ sessionID, after: request.after, limit: 100 }, { signal })
      .then(decode)
      .then(
        (page) => {
          if (!controller.signal.aborted) dispatch({ type: "loaded", attempt: request.attempt, page })
        },
        () => {
          if (!controller.signal.aborted) dispatch({ type: "failed", attempt: request.attempt })
        },
      )
  })

  // Only display the bounded names and numbers in the trace contract, never raw messages or command lines.
  const label = (event: EfpSessionTraceEvent) => {
    if (event.kind === "process.started" || event.kind === "process.succeeded" || event.kind === "process.failed")
      return language.t(`dialog.trace.${event.category}.${event.kind}`)

    return language.t(`dialog.trace.${event.kind}`)
  }

  const detail = (event: EfpSessionTraceEvent) => {
    if (event.kind === "step.started") return `${event.agentId} · ${event.providerId}/${event.modelId}`

    if (event.kind === "tool.started") return event.toolName

    if ("usage" in event && event.usage)
      return language.t("dialog.trace.tokens", { input: event.usage.inputTokens, output: event.usage.outputTokens })

    if ("exitCode" in event && event.exitCode !== undefined)
      return language.t("dialog.trace.exit", { code: event.exitCode })
  }

  return (
    <Dialog size="tall">
      <DialogHeader>
        <DialogTitle>{language.t("command.session.efpTrace")}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div class="min-h-0 flex-1 overflow-y-auto px-4" data-scrollable tabIndex={0}
          role="region" aria-label={language.t("command.session.efpTrace")} aria-busy={!!view().request}>
          <ol class="flex flex-col gap-2 text-13-regular text-text-base">
            <For each={view().events}>
              {(event) => (
                <li class="flex min-w-0 items-start gap-3">
                  <span class="shrink-0 text-text-weak tabular-nums">#{event.sequence}</span>
                  <span class="min-w-0 [overflow-wrap:anywhere]">
                    {label(event)}
                    <Show when={detail(event)}>{(value) => <span class="block text-text-weak">{value()}</span>}</Show>
                  </span>
                </li>
              )}
            </For>
          </ol>
          <Show when={view().empty}><p role="status">{language.t("dialog.trace.empty")}</p></Show>
          <Show when={view().failed}><p role="alert">{language.t("dialog.trace.failed")}</p></Show>
        </div>
      </DialogBody>
      <DialogFooter>
        <Show when={view().request} fallback={
          <Button variant="neutral" size="normal" onClick={() => dispatch({ type: "load" })}>
            {language.t(view().failed ? "common.retry" : view().more ? "common.loadMore" : "dialog.trace.refresh")}
          </Button>
        }>
          <span class="flex items-center gap-2 text-text-weak" role="status">
            <Loader class="size-3" />{language.t("common.loading")}
          </span>
        </Show>
      </DialogFooter>
    </Dialog>
  )
}
