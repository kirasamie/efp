import { usePlugin, type MountedSession, type SessionScreen } from "@opencode/plugin/gui"
import { builtinContext } from "@opencode/plugin/gui/builtin"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { uuid } from "@opencode/util/uuid"
import { Effect } from "effect"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { createEntry, entryWriterLayer } from "./tree-create-api"
import { creationFolder, createView, transitionCreate, type CreateState, type Entry } from "./tree-create-machine"

/** Render creation controls for one authorized workspace visit, above its live tree. */
export function TreeCreate(props: { session: MountedSession; screen: SessionScreen; open: (path: string) => void }) {
  const ctx = usePlugin()
  const workspace = builtinContext(ctx).sessions.workspaceEditor
  const tree = props.screen.file.tree
  const lifetime = new AbortController()
  const [state, setState] = createSignal<CreateState>({ status: "idle", parent: "" })
  const view = createMemo(() => createView(state()))

  if (workspace?.track) {
    onCleanup(workspace.track(() => ({ dirty: view().name.length > 0, writing: view().busy })))
  }

  const send = (event: Parameters<typeof transitionCreate>[1]) => setState((prev) => transitionCreate(prev, event))
  onCleanup(() => {
    lifetime.abort()
    send({ type: "dispose" })
  })

  // Only offer directories already visible in the tree. Never crawl the filesystem for this picker.
  const folders = createMemo(() => {
    const paths = new Set<string>()

    const visit = (dir: string) => {
      for (const node of tree.list(dir)) {
        if (node.type !== "directory") continue
        const path = creationFolder(node.path, props.session.directory)

        if (!path || paths.has(path)) continue
        paths.add(path)

        if (tree.state(path)?.expanded) visit(path)
      }
    }

    visit("")

    return paths
  })

  const parent = () => (folders().has(view().parent) || view().kind ? view().parent : "")

  const start = (kind: Entry["kind"]) => {
    send({ type: "choose", parent: parent() })
    send({ type: "start", kind })
  }

  /** Refresh the submitted folder only if the mounted visit still owns the same client. */
  const submit = async () => {
    const attempt = uuid()
    const pending = send({ type: "submit", attempt })

    if (pending.status !== "creating" || pending.attempt !== attempt) return
    const client = props.session.server.client
    const directory = props.session.directory

    const current = () => {
      const session = ctx.sessions.current()

      return (
        !lifetime.signal.aborted &&
        !ctx.signal.aborted &&
        session?.visit === props.session.visit &&
        session.directory === directory &&
        props.screen.file.root === directory &&
        workspace?.canEdit(session) &&
        session.server.client === client
      )
    }

    if (!current()) return send({ type: "done", attempt, result: "failed" })
    const signal = AbortSignal.any([ctx.signal, lifetime.signal, AbortSignal.timeout(20_000)])

    const result = await Effect.runPromise(
      createEntry(pending).pipe(Effect.provide(entryWriterLayer(client, directory))),
      { signal },
    ).catch(() => "unknown" as const)

    if (ctx.signal.aborted || lifetime.signal.aborted) return

    if (!current()) return send({ type: "done", attempt, result: "unknown" })
    send({ type: "done", attempt, result })

    if (result === "limited" || result === "failed") return

    if (pending.parent) tree.expand(pending.parent, { list: false })
    void tree.sync(pending.parent, { force: true })

    if (result === "created" && pending.kind === "file") props.open(pending.path)
  }

  return (
    <div class="flex shrink-0 flex-col gap-1 px-2 py-1 text-12-regular text-text-base">
      <div class="grid min-w-0 grid-cols-2 gap-1">
        <select
          data-tree-create-parent=""
          aria-label={ctx.t("create.parent")}
          title={parent() || ctx.t("create.root")}
          class="col-span-2 w-full min-w-0 truncate rounded border border-border-base bg-background-base px-1 py-1"
          disabled={!!view().kind}
          onChange={(event) => send({ type: "choose", parent: event.currentTarget.value })}
        >
          <option value="" selected={!parent()}>
            {ctx.t("create.root")}
          </option>
          <For each={Array.from(folders())}>
            {(path) => (
              <option value={path} selected={parent() === path}>
                {path}
              </option>
            )}
          </For>
          <Show when={parent() && !folders().has(parent())}>
            <option value={parent()} selected>
              {parent()}
            </option>
          </Show>
        </select>
        <Show when={!view().kind}>
          <Button size="small" variant="ghost" data-tree-create="file" onClick={() => start("file")}>
            <Icon name="plus" size="small" />
            {ctx.t("create.file")}
          </Button>
          <Button size="small" variant="ghost" data-tree-create="directory" onClick={() => start("directory")}>
            <Icon name="folder-add-left" size="small" />
            {ctx.t("create.directory")}
          </Button>
        </Show>
      </div>
      <Show when={view().kind}>
        {(kind) => (
          <form
            class="flex flex-col gap-1"
            aria-busy={view().busy}
            onSubmit={(event) => {
              event.preventDefault()
              void submit()
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.isComposing) return
              event.preventDefault()
              event.stopPropagation()
              send({ type: "cancel" })
            }}
          >
            <input
              data-tree-create-name=""
              ref={(input) => queueMicrotask(() => input.isConnected && input.focus({ preventScroll: true }))}
              class="min-w-0 rounded border border-border-base bg-background-base px-2 py-1"
              aria-label={ctx.t(kind() === "file" ? "create.fileName" : "create.folderName")}
              placeholder={ctx.t(kind() === "file" ? "create.fileName" : "create.folderName")}
              aria-invalid={!!view().error}
              value={view().name}
              disabled={view().busy}
              onInput={(event) => send({ type: "name", name: event.currentTarget.value })}
            />
            <Show when={view().error}>
              {(error) => (
                <div data-tree-create-error="" role="alert" class="text-text-danger">
                  {ctx.t(`create.${error()}`)}
                </div>
              )}
            </Show>
            <div class="flex justify-end gap-1">
              <Button
                size="small"
                variant="ghost"
                type="button"
                disabled={view().busy}
                onClick={() => send({ type: "cancel" })}
              >
                {ctx.t("editor.cancel")}
              </Button>
              <Button size="small" variant="outline" type="submit" disabled={view().busy}>
                {ctx.t(view().busy ? "create.busy" : "create.ok")}
              </Button>
            </div>
          </form>
        )}
      </Show>
    </div>
  )
}
