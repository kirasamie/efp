import { Button } from "@opencode/ui/button"
import { Match, Switch, createMemo } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServer } from "@/runtime/server/current"
import { useTabs } from "@/shell/tabs/tabs"
import { createWorkspaceSession } from "./workspace-session"

/** Mounted per checkout so a delayed reply cannot navigate away from another draft or project. */
export function OpenWorkspaceButton(props: { directory: string }) {
  const language = useLanguage()
  const server = useServer()
  const tabs = useTabs()
  const workspace = createWorkspaceSession({
    directory: props.directory,
    create: (input) => server.ctx.data.session.create(input).request,
    open: (sessionId) => {
      const tab = tabs.addSessionTab({ sessionId, server: server.key })
      tabs.setRegion(tab, "side", true)
      tabs.select(tab)
    },
  })
  const busy = createMemo(() => workspace.status() === "opening" || workspace.status() === "opened")

  return (
    <div class="flex flex-col items-start gap-1">
      <Button type="button" variant="outline" disabled={busy()} onClick={workspace.start}>
        {busy() ? language.t("session.new.starting") : language.t("session.new.workspace.open")}
      </Button>
      <div role="status" class="text-13-regular text-v2-text-text-muted">
        <Switch>
          <Match when={workspace.status() === "failed"}>{language.t("session.new.workspace.failed")}</Match>
          <Match when={workspace.status() === "unknown"}>{language.t("session.new.workspace.unknown")}</Match>
        </Switch>
      </div>
    </div>
  )
}
