import type { Context, MountedSession, SessionScreen } from "@opencode/plugin/gui"
import type { BuiltinWorkspaceEditor } from "@opencode/plugin/gui/builtin"
import { uuid } from "@opencode/util/uuid"
import { Effect } from "effect"
import { onCleanup, untrack } from "solid-js"
import { createStore, produce, unwrap } from "solid-js/store"
import { loadSource, saveSource, type Target } from "./editor-api"
import type { EditorSnapshot } from "./editor-code"
import { editablePath, editorView, transitionEditor, type EditorState } from "./editor-machine"

/** Drafts live in this window only and never cross server or workspace boundaries. */
export function documentKey(session: MountedSession, path: string) {
  return JSON.stringify([session.server.id, session.directory, path])
}

/** Scope asynchronous reads, saves and tab decisions to the document that requested them. */
export function createEditorDocuments(ctx: Context, workspace: BuiltinWorkspaceEditor) {
  const [documents, setDocuments] = createStore<Record<string, EditorState>>({})
  const history = new Map<string, EditorSnapshot>()
  const state = (key: string): EditorState => documents[key] ?? { status: "loading" }
  const dirty = (key: string) => editorView(state(key)).dirty

  const send = (key: string, event: Parameters<typeof transitionEditor>[1]) => {
    const current = untrack(() => unwrap(state(key)))
    const next = transitionEditor(current, event)

    if (!editorView(next).dirty) history.delete(key)

    if (next !== current) setDocuments(produce((items) => { items[key] = next }))

    return next
  }

  const release = (key: string) => {
    if (documents[key] && !dirty(key)) setDocuments(produce((items) => { delete items[key] }))
  }

  const hasDrafts = () => Object.keys(documents).some(dirty)

  const leave = (event: BeforeUnloadEvent) => {
    if (hasDrafts()) event.preventDefault()
  }

  if (workspace.track) {
    onCleanup(
      workspace.track(() => ({
        dirty: hasDrafts(),
        writing: Object.values(documents).some((item) => editorView(item).saving),
      })),
    )
  }

  window.addEventListener("beforeunload", leave, { signal: ctx.signal })

  /** Each view supplies the lifetime of a single read, including refreshes raised by the file watcher. */
  const observe = async (key: string, target: Target, signal: AbortSignal) => {
    const before = untrack(() => state(key))

    if (before.status === "saving") return
    const lifetime = AbortSignal.any([ctx.signal, signal])

    const result = await Effect.runPromise(loadSource(target).pipe(
      Effect.match({
        onSuccess: (disk) => ({ type: "observed" as const, disk }),
        onFailure: (type) => ({ type }),
      }),
    ), { signal: AbortSignal.any([lifetime, AbortSignal.timeout(20_000)]) }).catch(() => ({ type: "unavailable" as const }))

    if (lifetime.aborted) return
    const current = state(key)

    if ("base" in before && (!("base" in current) || before.base !== current.base)) return
    send(key, result)
  }

  /** Recheck the live client and root after any confirmation dialog, before starting the write. */
  const save = async (key: string, target: Target, screen: SessionScreen) => {
    const current = ctx.sessions.current()

    if (
      !current ||
      !workspace.canEdit(current) ||
      current.server.client !== target.client ||
      current.directory !== target.directory ||
      screen.file.root !== target.directory ||
      documentKey(current, target.path) !== key
    ) return false

    const token = uuid()
    const pending = send(key, { type: "save", token })

    if (pending.status !== "saving" || pending.token !== token) return false

    const result = await Effect.runPromise(saveSource(target, pending.base, pending.submitted), {
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(25_000)]),
    }).catch(() => ({ status: "failed" as const }))

    if (ctx.signal.aborted) return false

    if (result.status === "conflict") send(key, { type: "conflict", token, disk: result.disk })
    else send(key, { type: result.status, token })

    if (result.status !== "saved") return false

    if (screen.file.root === target.directory && ctx.sessions.current()?.server.client === target.client)
      void screen.file.sync(target.path, { force: true, silent: true })

    return !dirty(key)
  }

  /** A closed, discarded or saved clean tab needs no in-memory backing buffer. */
  const beforeClose = (session: MountedSession, screen: SessionScreen, path: string) => {
    const key = documentKey(session, path)
    const snapshot = state(key)
    const view = editorView(snapshot)

    if (!view.dirty) return

    if (view.saving) return Promise.resolve(false)
    const target = { client: session.server.client, directory: session.directory, path }

    const sameDocument = () => {
      const current = ctx.sessions.current()

      return !ctx.signal.aborted && current?.visit === session.visit && current.directory === target.directory &&
        current.server.client === target.client && screen.file.root === target.directory && documentKey(current, path) === key
    }

    return ctx.dialogs.select({
      title: ctx.t("editor.close", { path }),
      options: [
        ...(view.canSave ? [{ value: "save", title: ctx.t("editor.save") }] : []),
        { value: "cancel", title: ctx.t("editor.cancel") },
        { value: "discard", title: ctx.t("editor.discard") },
      ],
    }).then(async (choice) => {
      if (!sameDocument() || state(key) !== snapshot) return false

      if (choice === "save") return (await save(key, target, screen)) && sameDocument()

      if (choice !== "discard") return false
      history.delete(key)
      setDocuments(produce((items) => { delete items[key] }))

      return true
    }).catch(() => false)
  }

  return {
    state, dirty, send, observe, save, beforeClose, release,
    /** A narrow layout can unmount an edited tab. Only that same document may consume its snapshot. */
    restore(key: string) {
      const saved = history.get(key)
      history.delete(key)

      return saved
    },
    suspend(key: string, value: EditorSnapshot) {
      const view = editorView(state(key))

      if (view.dirty && view.draft === value.text) history.set(key, value)
    },
    canEdit: workspace.canEdit,
    /** Require a scoped workspace and the digest needed for conditional writes. */
    available: (session: MountedSession, path: string) =>
      workspace.canEdit(session) && !!globalThis.crypto?.subtle && editablePath(path),
  }
}

export type EditorDocuments = ReturnType<typeof createEditorDocuments>
