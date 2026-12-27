import { createKeyed, usePlugin, type MountedSession, type SessionScreen } from "@opencode/plugin/gui"
import { getFilename } from "@opencode/util/path"
import { Button } from "@opencode/ui/button"
import { createMemo, createSignal, Match, onCleanup, Show, Switch, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { EditorCode } from "./editor-code"
import { editorView } from "./editor-machine"
import { documentKey, type EditorDocuments } from "./editor-documents"

/** Hosts a single source tab and keeps the existing viewer available for comments and artifact previews. */
export default function WorkspaceEditor(props: {
  session: MountedSession
  screen: SessionScreen
  documents: EditorDocuments
  identity: string
  path: string
  tab: string
  line?: number
  viewer: JSX.Element
}) {
  const ctx = usePlugin()
  const key = props.identity
  const files = props.screen.file
  const docs = props.documents
  const lifetime = new AbortController()
  const target = () => ({ client: props.session.server.client, directory: props.session.directory, path: props.path })

  const belongs = () => !lifetime.signal.aborted && documentKey(props.session, props.path) === key &&
    files.root === props.session.directory

  const state = () => docs.state(key)
  const view = createMemo(() => editorView(state()))
  const [mode, setMode] = createSignal<"write" | "review" | "compare">("write")
  const [position, setPosition] = createStore({ line: 1, column: 1 })

  const compare = createMemo(() => {
    const current = state()

    if (current.status === "conflict") return current.disk.text

    if (mode() === "compare" && "base" in current) return current.base.text
  })

  const load = (signal: AbortSignal) => {
    if (belongs()) void docs.observe(key, target(), signal)
  }

  // Watch raw bytes again after a file notification or sidecar reconnection.
  createKeyed(() => ({ client: props.session.server.client, content: files.get(props.path)?.content }), () => {
    const controller = new AbortController()
    load(controller.signal)
    onCleanup(() => controller.abort())
  }, { equals: (a, b) => a?.client === b.client && a.content === b.content })
  onCleanup(() => {
    lifetime.abort()
    docs.release(key)
  })

  const save = () => {
    if (belongs()) void docs.save(key, target(), props.screen)
  }

  const exportDraft = () => {
    const draft = view().draft

    if (draft !== undefined)
      void ctx.system.save({ name: getFilename(props.path) + ".draft", content: draft }).catch(() =>
        ctx.dialogs.alert({ title: ctx.t("editor.exportFailed") }))
  }

  const edit = (text: string) => {
    const pin = !view().dirty
    docs.send(key, { type: "edit", text })

    // An edited preview must survive opening the next file from the tree.
    if (pin && view().dirty) ctx.layout.open(props.tab, props.session, { tab: "open" })
  }

  const reload = async () => {
    const before = state()

    const confirmed = await ctx.dialogs.confirm({
      title: ctx.t("editor.discardConfirm"), danger: true, confirm: ctx.t("editor.useDisk"),
    })

    if (!confirmed || ctx.signal.aborted || !belongs() || state() !== before) return
    docs.send(key, { type: "use-disk" })
    setMode("write")
  }

  const retry = () => {
    docs.send(key, { type: "retry" })
    load(lifetime.signal)
  }

  const original = () => view().readonly || (mode() === "review" && !view().dirty)

  const status = () => {
    if (view().saving) return ctx.t("editor.saving")

    if (view().dirty) return ctx.t("editor.dirty")

    return ctx.t("editor.position", { line: String(position.line), column: String(position.column) })
  }

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="flex shrink-0 flex-wrap items-center gap-1 border-b border-border-weak-base px-2 py-1">
        <span class="mr-auto truncate text-12-regular text-text-weak">{status()}</span>
        <Show when={!view().readonly}>
          <Button size="small" variant="ghost" disabled={view().dirty}
            onClick={() => setMode(original() ? "write" : "review")}>
            {original() ? ctx.t("editor.edit") : ctx.t("editor.review")}
          </Button>
        </Show>
        <Show when={!original() && view().draft !== undefined}>
          <Button size="small" variant="ghost" disabled={!!view().conflict}
            onClick={() => setMode(mode() === "compare" ? "write" : "compare")}>
            {mode() === "compare" ? ctx.t("editor.source") : ctx.t("editor.compare")}
          </Button>
          <Button size="small" disabled={!view().canSave} onClick={save}>{ctx.t("editor.save")}</Button>
        </Show>
      </div>
      <Show when={view().conflict}>
        <div role="alert" class="flex flex-wrap items-center gap-2 border-b border-border-weak-base p-2 text-12-medium text-text-strong">
          <span class="mr-auto">{ctx.t("editor.conflict")}</span>
          <Button size="small" variant="ghost" onClick={reload}>{ctx.t("editor.useDisk")}</Button>
          <Button size="small" onClick={() => {
            docs.send(key, { type: "keep-draft" })
            setMode("compare")
          }}>{ctx.t("editor.keepDraft")}</Button>
        </div>
      </Show>
      <Show when={view().error && view().draft !== undefined}>
        <div role="alert" class="flex flex-wrap items-center gap-2 p-2 text-12-medium text-text-strong">
          <span>{ctx.t("editor.error")}</span>
          <Button size="small" variant="outline" onClick={exportDraft}>{ctx.t("editor.export")}</Button>
        </div>
      </Show>
      <Switch>
        <Match when={original()}>
          <Show when={view().readonly}>
            <div role="status" class="p-2 text-12-regular text-text-weak">{ctx.t("editor.readonly")}</div>
          </Show>
          {props.viewer}
        </Match>
        <Match when={view().loading}>
          <div class="p-3 text-12-regular text-text-weak">{ctx.t("common.loading")}</div>
        </Match>
        <Match when={view().draft !== undefined}>
          <EditorCode path={props.path} label={ctx.t("editor.source")} value={view().draft ?? ""}
            restore={() => docs.restore(key)} suspend={(snapshot) => docs.suspend(key, snapshot)}
            original={compare()} line={props.line} save={save} edit={edit}
            position={(line, column) => setPosition({ line, column })} />
        </Match>
        <Match when={view().error}>
          <div role="alert" class="flex items-center gap-2 p-2 text-12-regular">
            {ctx.t("editor.unavailable")}
            <Button size="small" onClick={retry}>{ctx.t("editor.retry")}</Button>
          </div>
        </Match>
      </Switch>
    </div>
  )
}
