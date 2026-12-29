import { Button } from "@opencode/ui/button"
import { displayName } from "@opencode/ui/project-avatar"
import { uuid } from "@opencode/util/uuid"
import { Navigate, useLocation } from "@solidjs/router"
import { createEffect, onCleanup, Show, untrack } from "solid-js"
import { usePlatform } from "@/runtime/platform/platform"
import { useGlobal } from "@/runtime/server/runtime"
import { useLanguage } from "@/runtime/i18n/language"
import { EfpOpenWeb } from "@/settings/providers/efp-open-web"
import { EfpSetupNotice } from "@/settings/providers/efp-setup-notice"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { SessionPanelFrame, SessionRouteFrame } from "@/session/session-frame"
import { tabHref, useTabs } from "@/shell/tabs/tabs"
import type { LayoutRoute } from "@/shell/state/layout"
import { useProjectBrowser } from "./browse"
import { useProjectStart } from "./start"

export function ProjectLanding() {
  const tabs = useTabs()
  const paired = usePlatform().efpWeb

  const location = useLocation<{ source?: LayoutRoute }>()

  return (
    <Show when={tabs.restoreReady()}>
      {(_) => {
        // Restore once. Opening a tab from this screen already handles navigation.
        const tab = untrack(() => tabs.restoreTab(location.state?.source))

        if (tab) return <Navigate href={tabHref(tab)} />

        return paired ? <PairedProject directory={paired.directory} /> : <EmptyProjects />
      }}
    </Show>
  )
}

function PairedProject(props: { directory: string }) {
  const tabs = useTabs()
  const servers = useServers()
  const global = useGlobal()
  const language = useLanguage()
  let opening = false
  let closed = false
  onCleanup(() => { closed = true })
  createEffect(() => {
    const connection = servers.list[0]

    if (!connection || opening) return
    const server = ServerConnection.key(connection)
    const ctx = global.serverCtx(server)

    if (ctx?.sdk.connection.status() !== "connected") return
    opening = true
    const directory = props.directory
    void ctx.projects.add(directory).then(() => {
      if (closed) return
      tabs.rememberTarget(server, directory)
      void tabs.newDraft({ server, directory })
    })
  })

  return <div class="m-auto" role="status">{language.t("common.loading")}</div>
}

function EmptyProjects() {
  const language = useLanguage()

  const servers = useServers()

  const browse = useProjectBrowser()

  const action = useProjectStart()

  return (
    <SessionRouteFrame padded>
      <SessionPanelFrame raised>
        <div class="m-auto flex max-w-full flex-col items-center gap-3 px-6 text-center">
          <EfpSetupNotice />
          <Button
            size="large"
            variant="neutral"
            disabled={action.target().type === "loading"}
            onClick={() => action.start(uuid())}
          >
            {language.t(startLabels[action.target().type])}
          </Button>
          <div class="max-w-full break-words text-13-regular text-v2-text-text-muted">
            <Show when={action.target().project}>
              {(project) => (
                <>
                  <bdi>{displayName(project())}</bdi>
                  <span aria-hidden="true"> · </span>
                </>
              )}
            </Show>
            <Show when={action.target().connection}>{(conn) => <bdi>{servers.label(conn())}</bdi>}</Show>
          </div>
          <Button variant="ghost-muted" onClick={() => browse()}>
            {language.t("project.browse.title")}
          </Button>
          <EfpOpenWeb centered />
        </div>
      </SessionPanelFrame>
    </SessionRouteFrame>
  )
}

const startLabels = {
  loading: "common.loading",
  new: "command.session.new",
  add: "session.new.project.add",
  reconnect: "project.start.reconnect",
} as const
