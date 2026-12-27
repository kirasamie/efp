import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { createEntry, EntryWriter } from "./tree-create-api"
import { creationFolder, transitionCreate, type CreateState } from "./tree-create-machine"

const draft: CreateState = { status: "editing", kind: "file", name: "notes.md", parent: "src" }

const submit = { type: "submit", attempt: "one" } as const

test("uses one canonical folder key for native listings, refreshes and nested creation", () => {
  for (const [root, raw] of [
    ["C:\\work", "src\\sub\\"],
    ["/work", "src/sub/"],
    ["C:\\work", "src/sub"],
  ]) {
    const parent = creationFolder(raw, root)
    expect(parent).toBe("src/sub")
    expect(transitionCreate({ ...draft, parent }, submit)).toMatchObject({
      status: "creating",
      path: "src/sub/notes.md",
      parent: "src/sub",
    })
  }

  for (const path of [".git/", "src/.git/", "src/../", "/outside/", "src/NUL/", "src\\other/"]) {
    expect(creationFolder(path, "/work")).toBe("")
  }
})

test("accepts a single leaf in a visible folder or the project root", () => {
  for (const name of ["", " ", "..", "./x", "a\\b", "x:y", "NUL", ".git", "a.", "a*", "a?"]) {
    expect(transitionCreate({ ...draft, name }, submit)).toMatchObject({ status: "editing", error: "invalid" })
  }

  expect(transitionCreate(draft, submit)).toMatchObject({ status: "creating", path: "src/notes.md" })
  expect(transitionCreate({ ...draft, parent: "", kind: "directory", name: "Мои файлы" }, submit)).toMatchObject({
    path: "Мои файлы",
    kind: "directory",
  })
})

test("claims creation once and ignores stale completions and cancellation during a write", () => {
  const pending = transitionCreate(draft, submit)
  expect(transitionCreate(pending, submit)).toBe(pending)
  expect(transitionCreate(pending, { type: "cancel" })).toBe(pending)
  expect(transitionCreate(pending, { type: "done", attempt: "old", result: "created" })).toBe(pending)

  for (const result of ["exists", "unknown", "limited", "failed"] as const) {
    const retry = transitionCreate(pending, { type: "done", attempt: "one", result })
    expect(retry).toEqual({ ...draft, error: result })
    expect(transitionCreate(retry, { type: "cancel" })).toEqual({ status: "idle", parent: "src" })
  }

  const gone = transitionCreate(pending, { type: "dispose" })
  expect(transitionCreate(gone, { type: "done", attempt: "one", result: "created" })).toBe(gone)
  expect(transitionCreate(pending, { type: "done", attempt: "one", result: "created" })).toEqual({
    status: "idle",
    parent: "src",
  })
})

test("a failed request is never replayed, and an interrupted request cannot report success", async () => {
  const calls: string[] = []
  const program = createEntry({ path: "src/file", kind: "file" })

  const failed = Layer.succeed(EntryWriter, {
    create: ({ path }) => {
      calls.push(path)

      return Effect.fail("limited" as const)
    },
  })

  expect(await Effect.runPromise(program.pipe(Effect.provide(failed)))).toBe("limited")
  expect(calls).toEqual(["src/file"])
  const pending = Layer.succeed(EntryWriter, { create: () => Effect.never })
  const abort = new AbortController()
  const request = Effect.runPromise(program.pipe(Effect.provide(pending)), { signal: abort.signal })
  abort.abort()
  expect(await request.catch(() => "cancelled")).toBe("cancelled")
})
