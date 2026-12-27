import { basicSetup } from "codemirror"
import { historyField, indentWithTab } from "@codemirror/commands"
import { css } from "@codemirror/lang-css"
import { html } from "@codemirror/lang-html"
import { javascript } from "@codemirror/lang-javascript"
import { json } from "@codemirror/lang-json"
import { markdown } from "@codemirror/lang-markdown"
import { python } from "@codemirror/lang-python"
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language"
import { unifiedMergeView } from "@codemirror/merge"
import { Compartment, EditorState, Transaction } from "@codemirror/state"
import { EditorView, keymap } from "@codemirror/view"
import { tags } from "@lezer/highlight"
import { createKeyed } from "@opencode/plugin/gui"
import { onCleanup, onMount } from "solid-js"

function language(path: string) {
  const ext = path.split(".").at(-1)?.toLowerCase()

  if (ext === "py" || ext === "pyi") return python()

  if (ext === "json") return json()

  if (ext === "html" || ext === "htm") return html()

  if (ext === "css") return css()

  if (ext === "md" || ext === "markdown") return markdown()

  if (ext && /^(?:[cm]?[jt]s|[jt]sx)$/.test(ext))
    return javascript({ jsx: ext.endsWith("x"), typescript: ext.includes("ts") })

  return []
}

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text-strong)", background: "var(--background-base)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-family-mono, monospace)", fontSize: "13px", lineHeight: "1.65" },
  ".cm-content": { caretColor: "var(--text-strong)", paddingBottom: "40vh" },
  ".cm-cursor": { borderLeftColor: "var(--text-strong)" },
  ".cm-gutters, .cm-panels, .cm-tooltip": {
    backgroundColor: "var(--surface-base)", color: "var(--text-weak)", borderColor: "var(--border-weak-base)",
  },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--surface-base-hover)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--syntax-property) 25%, transparent)",
  },
  ".cm-textfield, .cm-button": {
    color: "var(--text-strong)", background: "var(--surface-base)", borderColor: "var(--border-weak-base)",
  },
})

const colors = HighlightStyle.define([
  { tag: tags.comment, color: "var(--syntax-comment)" },
  { tag: [tags.keyword, tags.modifier], color: "var(--syntax-keyword)" },
  { tag: [tags.string, tags.regexp], color: "var(--syntax-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--syntax-primitive)" },
  { tag: [tags.propertyName, tags.function(tags.variableName)], color: "var(--syntax-property)" },
  { tag: [tags.typeName, tags.className, tags.tagName], color: "var(--syntax-type)" },
])

/** Keep only the immutable undo field and selection, never a view or its callbacks. */
function snapshot(state: EditorState) {
  return { text: state.doc.toString(), selection: state.selection, undo: state.field(historyField) }
}

export type EditorSnapshot = ReturnType<typeof snapshot>

/** Mount one CodeMirror view, retaining its cursor and undo history when panel chrome changes. */
export function EditorCode(props: {
  path: string
  value: string
  original?: string
  label: string
  line?: number
  restore(): EditorSnapshot | undefined
  suspend(value: EditorSnapshot): void
  save(): void
  edit(text: string): void
  position(line: number, column: number): void
}) {
  let root!: HTMLDivElement
  onMount(() => {
    const compare = new Compartment()
    const saved = props.restore()
    const restored = saved?.text === props.value ? saved : undefined

    const editor = new EditorView({
      parent: root,
      doc: props.value,
      selection: restored?.selection,
      extensions: [
        restored ? historyField.init(() => restored.undo) : [],
        EditorView.contentAttributes.of({ "aria-label": props.label, spellcheck: "false" }),
        keymap.of([{ key: "Mod-s", preventDefault: true, run: () => { props.save();

 return true } }, indentWithTab]),
        basicSetup, language(props.path), syntaxHighlighting(colors), theme, compare.of([]),
        EditorState.tabSize.of(2),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const text = update.state.doc.toString()

            if (text !== props.value) props.edit(text)
          }

          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head
            const line = update.state.doc.lineAt(head)
            props.position(line.number, head - line.from + 1)
          }
        }),
      ],
    })

    onCleanup(() => {
      props.suspend(snapshot(editor.state))
      editor.destroy()
    })
    // External edits and explicit reloads replace the displayed draft without creating a local undo step.
    createKeyed(() => props.value, (text) => {
      if (text === editor.state.doc.toString()) return
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: text },
        annotations: Transaction.addToHistory.of(false),
      })
    })
    // The conflict base is always the last disk revision. Editing the proposed result stays possible.
    createKeyed(() => ({ original: props.original }), ({ original }) => {
      editor.dispatch({
        effects: compare.reconfigure(original === undefined ? [] : unifiedMergeView({
          original, mergeControls: false, highlightChanges: true,
        })),
      })
    }, { equals: (a, b) => a?.original === b.original })
    // Opening from a diff or a chat link reveals the referenced source line.
    createKeyed(() => props.line, (number) => {
      const line = editor.state.doc.line(Math.min(editor.state.doc.lines, Math.max(1, number)))
      editor.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) })
    })
  })

  return <div ref={root} class="relative min-h-0 flex-1 overflow-hidden" />
}
