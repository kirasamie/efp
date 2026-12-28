import { expect, test } from "bun:test"
import { decodeSource, encodeSource, editablePath, transitionEditor, editorView, type EditorState } from "./editor-machine"

const original = { text: "first\n", bom: true, eol: "\r\n" } as const

const ready: EditorState = { status: "editing", base: original, draft: original.text }

const changed = transitionEditor(ready, { type: "edit", text: "changed\n" })

const saving = transitionEditor(changed, { type: "save", token: "A" })

test("keeps the byte representation for UTF-8 with BOM, CRLF and no trailing newline", () => {
  const bytes = new TextEncoder().encode("\uFEFFстрока\r\ncode")
  const source = decodeSource(bytes)
  expect(source).toEqual({ text: "строка\ncode", bom: true, eol: "\r\n" })
  expect(new TextEncoder().encode(encodeSource(source!))).toEqual(bytes)
  expect(decodeSource(new Uint8Array())).toEqual({ text: "", bom: false, eol: "\n" })
  expect(decodeSource(new Uint8Array([0xc3]))).toBeUndefined()

  for (const byte of [0, 7, 27, 127]) expect(decodeSource(new Uint8Array([byte]))).toBeUndefined()
  expect(decodeSource(new TextEncoder().encode("a\r\nb\nc"))).toBeUndefined()
  expect(decodeSource(new Uint8Array(2 * 1024 * 1024 + 1))).toBeUndefined()
})

test("only opens relative workspace paths, never links, absolute or control paths", () => {
  expect(editablePath("src/пример #1.ts")).toBe(true)

  for (const path of ["", "c:/abc", ".git/config", "x/.Git/config", "../outside", "a\\..\\b", "/tmp/file", "file://doc", "src/NUL.txt", "a/GIT~1/config", "a/.. ", "src/COM¹.txt", "a/aux .txt", "foo?.md", "CONOUT$"])
    expect(editablePath(path)).toBe(false)
})

test("a write owns the exact submitted text, not the next edit, and cannot be submitted twice", () => {
  expect(editorView(ready).canSave).toBe(false)
  expect(editorView(changed).dirty).toBe(true)
  expect(transitionEditor(saving, { type: "save", token: "B" })).toBe(saving)
  const newer = transitionEditor(saving, { type: "edit", text: "newer" })
  expect(transitionEditor(newer, { type: "saved", token: "B" })).toBe(newer)
  const done = transitionEditor(newer, { type: "saved", token: "A" })
  expect(done).toMatchObject({ status: "editing", draft: "newer", base: { text: "changed\n" } })
  expect(editorView(done).dirty).toBe(true)
  expect(editorView(transitionEditor(saving, { type: "saved", token: "A" })).dirty).toBe(false)
})

test("a concurrent edit requires explicit resolution and preserves the draft on save failure", () => {
  const disk = { ...original, text: "agent\n" }
  const conflict = transitionEditor(saving, { type: "conflict", token: "A", disk })
  expect(editorView(conflict).canSave).toBe(false)
  expect(transitionEditor(conflict, { type: "save", token: "B" })).toBe(conflict)
  expect(transitionEditor(conflict, { type: "use-disk" })).toMatchObject({ draft: disk.text, base: disk })
  const merged = transitionEditor(conflict, { type: "keep-draft" })
  expect(merged).toMatchObject({ draft: "changed\n", base: disk })
  const retry = transitionEditor(merged, { type: "save", token: "B" })
  const failed = transitionEditor(retry, { type: "failed", token: "B" })
  expect(editorView(failed)).toMatchObject({ dirty: true, canSave: true, error: true })
  expect(transitionEditor(failed, { type: "edit", text: disk.text })).toEqual({ ...ready, base: disk, draft: disk.text })
})

test("a file watcher reloads clean code but never replaces an unsaved draft", () => {
  const disk = { ...original, text: "external" }
  expect(transitionEditor(ready, { type: "observed", disk })).toMatchObject({ draft: disk.text })
  expect(transitionEditor(changed, { type: "observed", disk })).toMatchObject({ status: "conflict", draft: "changed\n" })
  expect(transitionEditor(saving, { type: "observed", disk })).toBe(saving)
  const closed = transitionEditor(saving, { type: "dispose" })
  expect(transitionEditor(closed, { type: "saved", token: "A" })).toBe(closed)
})

test("undo during a conflict preserves the draft across repeated and newer observations", () => {
  const first = { ...original, text: "external" }
  const latest = { ...original, text: "newer" }
  const conflict = transitionEditor(changed, { type: "observed", disk: first })
  const undo = transitionEditor(conflict, { type: "edit", text: original.text })
  const repeated = transitionEditor(undo, { type: "observed", disk: first })
  expect(editorView(repeated)).toMatchObject({ draft: original.text, dirty: true, conflict: first, canSave: false })
  const current = transitionEditor(repeated, { type: "observed", disk: latest })
  expect(editorView(current)).toMatchObject({ draft: original.text, dirty: true, conflict: latest, canSave: false })
  expect(transitionEditor(current, { type: "save", token: "B" })).toBe(current)
  const accepted = transitionEditor(current, { type: "use-disk" })
  expect(editorView(accepted)).toMatchObject({ draft: latest.text, dirty: false })
  const kept = transitionEditor(current, { type: "keep-draft" })
  expect(kept).toMatchObject({ base: latest, draft: original.text })
  expect(editorView(kept).canSave).toBe(true)
})

test("undo while saving is preserved if another writer wins", () => {
  const disk = { ...original, text: "external" }
  const undo = transitionEditor(saving, { type: "edit", text: original.text })
  const conflict = transitionEditor(undo, { type: "conflict", token: "A", disk })
  expect(editorView(conflict)).toMatchObject({ draft: original.text, conflict: disk, dirty: true, canSave: false })
  expect(transitionEditor(conflict, { type: "observed", disk: original })).toEqual(ready)
  const restored = transitionEditor(saving, { type: "conflict", token: "A", disk: original })
  expect(restored).toEqual(changed)
})
