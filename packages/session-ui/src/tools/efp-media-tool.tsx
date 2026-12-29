import { Button } from "@opencode/ui/button"
import { Card } from "@opencode/ui/card"
import { useI18n } from "@opencode/ui/context/i18n"
import { Icon } from "@opencode/ui/icon"
import type { EfpImageInfo } from "@opencode/util/efp-media-receipt"
import { createMemo, For, Show } from "solid-js"
import { GenericTool } from "../components/basic-tool"
import { useData } from "../context"
import { useMarkdown } from "../context/markdown"
import { savedMedia } from "./efp-media"
import type { ToolProps } from "./tool-renderer"

/** Show the save-time snapshot. Only the user's click asks the active session to open the current file. */
export function EfpMediaTool(props: ToolProps) {
  const data = useData()
  const markdown = useMarkdown()
  const i18n = useI18n()
  const saved = createMemo(() => savedMedia(props.status, props.output))

  const image = (info: EfpImageInfo) =>
    i18n.t(`efp.media.image.${info.transparency}`, { width: info.width, height: info.height })

  return (
    <Show when={saved()} keyed fallback={<GenericTool {...props} />}>
      {(receipt) => {
        const price = () =>
          receipt.estimatedUsd.toLocaleString(i18n.locale(), {
            style: "currency",
            currency: "USD",
            maximumSignificantDigits: 17,
          })

        return (
          <Card variant={receipt.warnings.length ? "warning" : "normal"} data-focus-scope>
            <div class="flex min-w-0 flex-col gap-1.5 text-[13px] leading-[var(--line-height-compact)]">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-medium">{i18n.t(`efp.media.saved.${receipt.operation}`)}</span>
                <Show when={markdown?.openProjectFile && data.sessionID}>
                  {(sessionID) => (
                    <Button
                      size="small"
                      variant="outline"
                      icon="open-file"
                      onClick={() => markdown?.openProjectFile?.(sessionID(), receipt.asset)}
                    >
                      {i18n.t("ui.sessionReview.openFile")}
                    </Button>
                  )}
                </Show>
              </div>
              <code dir="ltr" class="break-all font-mono font-[440] tracking-[-0.04px]">
                {receipt.asset}
              </code>
              <div class="flex flex-wrap gap-x-3 gap-y-1 text-v2-text-text-muted">
                <Show when={receipt.operation !== "copy" && receipt.sourceImage}>
                  {(source) => <span>{i18n.t("efp.media.source", { image: image(source()) })}</span>}
                </Show>
                <Show when={receipt.image}>{(result) => <span>{image(result())}</span>}</Show>
                <span>{receipt.bytes.toLocaleString(i18n.locale(), { style: "unit", unit: "byte", unitDisplay: "long" })}</span>
              </div>
              <div class="flex flex-wrap gap-x-3 gap-y-1 text-v2-text-text-muted">
                <Show when={receipt.model}>
                  {(model) => (
                    <>
                      <span class="break-all">{model()}</span>
                      <span>{i18n.t(`settings.efpProvider.autoEffort.${receipt.effort}`)}</span>
                    </>
                  )}
                </Show>
                <span>{receipt.model ? i18n.t("efp.media.estimate", { price: price() }) : price()}</span>
                <code dir="ltr" class="truncate font-mono font-[440] tracking-[-0.04px]" title={receipt.sha256}>
                  {i18n.t("efp.media.digest", { value: receipt.sha256 })}
                </code>
              </div>
              <For each={receipt.warnings}>
                {(warning) => (
                  <div class="flex items-start gap-1.5">
                    <Icon name="outline-hexagonal-warning" size="small" class="shrink-0 text-v2-state-fg-warning" />
                    {i18n.t(`efp.media.warning.${warning}`)}
                  </div>
                )}
              </For>
            </div>
          </Card>
        )
      }}
    </Show>
  )
}
