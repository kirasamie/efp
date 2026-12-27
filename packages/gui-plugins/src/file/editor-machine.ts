/** The editor uses LF internally. Preserve the exact encoding when reconstructing either revision. */
export type Source = { text: string; bom: boolean; eol: "\n" | "\r\n" }

const limit = 2 * 1024 * 1024

/** An absolute path, link, control directory or an empty component cannot be an editor target. */
export function editablePath(path: string) {
  return path.split("/").every((part) =>
    !!part && !/[\\:*?"<>|\x00-\x1f]|[. ]$|^\.git$|^git~\d+$|^(con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i.test(part))
}

/** A file that cannot round-trip byte for byte remains in the original viewer. */
export function decodeSource(bytes: Uint8Array): Source | undefined {
  if (bytes.length > limit || bytes.includes(0)) return
  const bom = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191

  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes)

    if (/[\x00-\x08\x0e-\x1f\x7f]/.test(raw)) return
    const eol = raw.includes("\r\n") ? "\r\n" : "\n"

    if (/\r(?!\n)/.test(raw) || (eol === "\r\n" && /(^|[^\r])\n/.test(raw))) return

    return { text: raw.replaceAll("\r\n", "\n"), bom, eol }
  } catch {
    return
  }
}

/** Rebuild the UTF-8 input to the revision hash or conditional save. */
export function encodeSource(source: Source) {
  return (source.bom ? "\uFEFF" : "") + source.text.replaceAll("\n", source.eol)
}

type BufferState = { base: Source; draft: string }

/** A pending save owns its submitted text even while typing continues. */
export type EditorState =
  | { status: "loading" | "unavailable" | "readonly" | "disposed" }
  | (BufferState & { status: "editing" | "failed" })
  | (BufferState & { status: "saving"; token: string; submitted: string })
  | (BufferState & { status: "conflict"; disk: Source })

type EditorEvent =
  | { type: "observed"; disk: Source }
  | { type: "edit"; text: string }
  | { type: "save" | "saved" | "failed"; token: string }
  | { type: "conflict"; token: string; disk: Source }
  | { type: "use-disk" | "keep-draft" | "dispose" | "unavailable" | "readonly" | "retry" }

function open(base: Source, draft = base.text): EditorState {
  return { status: "editing", base, draft }
}

/** Files observed after a save may include a subsequent edit by a different user or agent. */
function observe(state: EditorState, disk: Source): EditorState {
  if (!("base" in state)) return open(disk)

  if (state.draft === disk.text) return open(disk)

  if (state.base.text === disk.text && state.base.bom === disk.bom && state.base.eol === disk.eol)
    return state.status === "conflict" || state.status === "saving" ? open(disk, state.draft) : state

  if (state.draft === state.base.text && state.status !== "conflict" && state.status !== "saving") return open(disk)

  return { status: "conflict", base: state.base, draft: state.draft, disk }
}

/** Reject late responses and never let a watcher discard a dirty document. */
export function transitionEditor(state: EditorState, event: EditorEvent): EditorState {
  if (state.status === "disposed") return state

  if (event.type === "dispose") return { status: "disposed" }

  if (event.type === "observed") return state.status === "saving" ? state : observe(state, event.disk)

  if (!("base" in state)) {
    if (event.type === "unavailable" || event.type === "readonly") return { status: event.type }

    if (event.type === "retry") return { status: "loading" }

    return state
  }

  if (event.type === "edit") {
    if (event.text === state.draft) return state

    if (state.status === "saving" || state.status === "conflict") return { ...state, draft: event.text }

    return open(state.base, event.text)
  }

  if (state.status === "conflict") {
    if (event.type === "use-disk") return open(state.disk)

    if (event.type === "keep-draft") return open(state.disk, state.draft)

    return state
  }

  if (state.status === "saving") {
    if (!("token" in event) || state.token !== event.token) return state

    if (event.type === "saved") return open({ ...state.base, text: state.submitted }, state.draft)

    if (event.type === "failed") return { status: "failed", base: state.base, draft: state.draft }

    if (event.type === "conflict") return observe(state, event.disk)

    return state
  }

  if (event.type === "save" && state.draft !== state.base.text)
    return { ...state, status: "saving", token: event.token, submitted: state.draft }

  if (event.type === "unavailable" || event.type === "readonly")
    return state.draft !== state.base.text ? { ...state, status: "failed" } : { status: event.type }

  return state
}

/** Presentation and closing guards share the same decisions. */
export function editorView(state: EditorState) {
  const saving = state.status === "saving"
  const dirty = "base" in state && (state.draft !== state.base.text || saving || state.status === "conflict")

  return {
    dirty,
    saving,
    draft: "draft" in state ? state.draft : undefined,
    conflict: state.status === "conflict" ? state.disk : undefined,
    canSave: dirty && (state.status === "editing" || state.status === "failed"),
    error: state.status === "failed" || state.status === "unavailable",
    readonly: state.status === "readonly",
    loading: state.status === "loading",
  }
}
