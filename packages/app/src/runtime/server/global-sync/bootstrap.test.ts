import { describe, expect, test } from "bun:test"
import { QueryClient } from "@tanstack/solid-query"
import { OpenCode, type LocationGetInput } from "@opencode/client/promise"
import { createStore } from "solid-js/store"
import { createRoot, createSignal } from "solid-js"
import { createRegisteredProjects, lastUsedCheckout, resolveLocalProject } from "./registration"
import { bootstrapGlobal, inferHomeDirectory, loadPathQuery, loadProjects, loadProjectsQuery } from "./bootstrap"
import { ServerScope } from "@/runtime/server/scope"
import type { ServerApi } from "@/runtime/server/api"
import { createServerTransport } from "@/runtime/server/client"
import type { ServerSync } from "@/runtime/server/sync"
import { worktreeInventoryKey } from "@/workspaces/inventory"

test("bootstraps projects through the native store setter and preserves subsequent updates", async () => {
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(new Request(input, init).url)

        if (url.pathname === "/api/location")
          return Response.json({
            directory: "/repo",
            project: { id: "project", directory: "/repo", canonical: "/repo" },
          })

        if (url.pathname === "/api/project")
          return Response.json([{ id: "project", canonical: "/repo", time: { created: 1, updated: 1 }, sandboxes: [] }])
        throw new Error(`Unexpected request: ${url.pathname}`)
      },
      { preconnect() {} },
    ),
  })

  const [store, setStore] = createStore<ServerSync["data"]>({
    path: { state: "", config: "", worktree: "", directory: "", home: "" },
    project: [],
    provider_auth: {},
    config: {},
  })

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  try {
    await bootstrapGlobal({ serverAPI: api, scope: ServerScope.local, setGlobalStore: setStore, queryClient })
    expect(store.project.map((project) => [project.id, project.worktree])).toEqual([["project", "/repo"]])

    setStore("project", (projects) => projects.map((project) => ({ ...project, name: "Renamed" })))
    expect(store.project[0]?.name).toBe("Renamed")
    setStore("project", [])
    expect(store.project).toEqual([])

    await bootstrapGlobal({ serverAPI: api, scope: ServerScope.local, setGlobalStore: setStore, queryClient })
    expect(store.project.map((project) => [project.id, project.worktree])).toEqual([["project", "/repo"]])
    expect(store.config).toEqual({})

    // A refetch keeps the inventory a view already loaded for this project.
    queryClient.setQueryData(worktreeInventoryKey(ServerScope.local, "project"), [
      { directory: "/repo" },
      { directory: "/repo/feature", strategy: "git" },
    ])
    await bootstrapGlobal({ serverAPI: api, scope: ServerScope.local, setGlobalStore: setStore, queryClient })
    expect(store.project[0]?.sandboxes).toEqual(["/repo/feature"])
    expect(store.project[0]?.worktrees).toEqual([
      { directory: "/repo" },
      { directory: "/repo/feature", strategy: "git" },
    ])
  } finally {
    queryClient.clear()
  }
})

// Chromium aborts in-flight loopback requests with ERR_NETWORK_CHANGED when Windows reconfigures an
// adapter; the client wraps that as ClientError("Transport"), which the bootstrap retry must see through.
test("recovers project metadata after the connection to the server is dropped", async () => {
  const body = JSON.stringify([{ id: "project", canonical: "/repo", time: { created: 1, updated: 1 }, sandboxes: [] }])
  let dropped = 0
  const requests: string[] = []

  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        if (dropped >= 2) return
        dropped += 1
        socket.terminate()
      },
      data(socket, chunk) {
        requests.push(String(chunk).split(" ")[0] ?? "")
        socket.end(
          `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\naccess-control-allow-origin: *\r\nconnection: close\r\n\r\n${body}`,
        )
      },
    },
  })

  const transport = createServerTransport({ http: { url: `http://127.0.0.1:${server.port}` } })

  try {
    const result = await new QueryClient({ defaultOptions: { queries: { retry: false } } }).fetchQuery(
      loadProjectsQuery(ServerScope.local, transport.api.project),
    )

    expect(dropped).toBe(2)
    // happy-dom's fetch adds a CORS preflight; only the GET is the retried API call.
    expect(requests.filter((method) => method === "GET")).toHaveLength(1)
    expect(result).toMatchObject([{ id: "project", worktree: "/repo" }])
  } finally {
    server.stop(true)
  }
})

describe("query keys", () => {
  test("partitions identical directories by server scope and loads current location metadata", async () => {
    const calls: unknown[] = []

    // SAFETY: the path query reads only `directory` and `project.directory` from the location it gets.
    const location = {
      get: async (input?: LocationGetInput) => {
        calls.push(input)

        return { directory: "/repo/subpath", project: { id: "project", directory: "/repo" } }
      },
    } as ServerApi["location"]

    // SAFETY: a remote server's scope is its origin string, which is how the app scopes it.
    const remote = "https://debian.example" as typeof ServerScope.local

    expect([...loadPathQuery(ServerScope.local, "/repo", location).queryKey]).toEqual(["local", "/repo", "path"])
    expect([...loadPathQuery(remote, "/repo", location).queryKey]).toEqual(["https://debian.example", "/repo", "path"])

    const result = await new QueryClient().fetchQuery(loadPathQuery(ServerScope.local, "/repo/subpath", location))

    expect(calls).toEqual([{ location: { directory: "/repo/subpath" } }])
    expect(result).toMatchObject({ directory: "/repo/subpath", worktree: "/repo" })
    expect(inferHomeDirectory("/Users/kamil/Developer/opencode")).toBe("/Users/kamil")
    expect(inferHomeDirectory("/home/ubuntu/workspace/repo")).toBe("/home/ubuntu")
    expect(inferHomeDirectory("C:\\Users\\luke\\repo")).toBe("C:\\Users\\luke")
    expect(inferHomeDirectory("/repo/subpath")).toBe("")
  })

  test("loads project metadata in server order without enumerating any project's worktrees", async () => {
    const requests: string[] = []

    const api = OpenCode.make({
      baseUrl: "http://localhost:3000",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(new Request(input, init).url)
          requests.push(url.pathname)

          if (url.pathname !== "/api/project") throw new Error(`Unexpected request: ${url}`)

          return Response.json([
            ...Array.from({ length: 300 }, (_, index) => ({
              id: `historical-${index.toString().padStart(3, "0")}`,
              canonical: `/history/${index}`,
              time: { created: 1, updated: 1 },
              sandboxes: [],
            })),
            { id: "b", canonical: "/b", time: { created: 1, updated: 1 }, sandboxes: [] },
            { id: "a", canonical: "/a", time: { created: 1, updated: 1 }, sandboxes: ["/a/legacy"] },
            { id: "test", canonical: "/tmp/opencode-test-1", time: { created: 1, updated: 1 }, sandboxes: [] },
          ])
        },
        { preconnect() {} },
      ),
    })

    const result = await new QueryClient().fetchQuery(loadProjectsQuery(ServerScope.local, api.project))

    expect(requests).toEqual(["/api/project"])
    expect(result).toHaveLength(303)
    expect(result.slice(300)).toMatchObject([
      { id: "b", worktree: "/b", sandboxes: [], worktrees: [{ directory: "/b" }] },
      { id: "a", worktree: "/a", sandboxes: ["/a/legacy"], worktrees: [{ directory: "/a" }] },
      { id: "test", worktree: "/tmp/opencode-test-1" },
    ])
  })
})

test("opening a project cannot reuse the empty snapshot started before registration", async () => {
  const [store, setGlobalStore] = createStore<ServerSync["data"]>({
    path: { state: "", config: "", worktree: "", directory: "", home: "" },
    project: [], provider_auth: {}, config: {},
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const gate = Promise.withResolvers<void>()
  let reads = 0
  const project = { list: async () => {
    if (++reads === 1) {
      await gate.promise
      return []
    }
    return [{ id: "fresh", canonical: "/fresh", time: { created: 1, updated: 1, active: 1 }, sandboxes: [] }]
  } }
  const input = { scope: ServerScope.local, project, queryClient, setGlobalStore }
  try {
    const pending = loadProjects(input)
    const added = loadProjects({ ...input, afterRegistration: true })
    gate.resolve()
    await Promise.all([pending, added])
    expect(store.project.map((p) => p.worktree)).toEqual(["/fresh"])
    expect(reads).toBe(2)
  } finally {
    queryClient.clear()
  }
})

test("a confirmed directory is visible through a late bootstrap and is replaced by live metadata only once", async () => {
  const view = createRoot((dispose) => {
    const [list, set] = createSignal<ServerSync["data"]["project"]>([])
    return { ...createRegisteredProjects(list), set, dispose }
  })
  const one = Promise.withResolvers<void>()
  const two = Promise.withResolvers<void>()
  const resolved = { id: "local", directory: "/new", canonical: "/new" }
  const errors: unknown[] = []
  try {
    const row = view.register(resolved, () => one.promise, (error) => errors.push(error))
    view.set([])
    view.register(resolved, () => two.promise, (error) => errors.push(error))
    one.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(view.visible().map((p) => p.worktree)).toEqual(["/new"])
    view.set([{ ...row, name: "Current" }])
    expect(view.visible().map((p) => p.name)).toEqual(["Current"])
    two.resolve()
    await Promise.resolve()
    await Promise.resolve()
    view.set([])
    expect(view.visible()).toHaveLength(0)
    expect(errors).toHaveLength(0)
  } finally {
    view.dispose()
  }
})

test("a dropped local project lookup uses the reconnected client and never retries a permission denial", async () => {
  const resolved = { directory: "/new", project: { id: "local", directory: "/new", canonical: "/new" } }
  let reads = 0
  const result = await resolveLocalProject(async () => {
    if (++reads === 1) throw new Error("Transport", { cause: new TypeError("Failed to fetch") })
    return resolved
  })
  expect(reads).toBe(2)
  expect(result).toEqual(resolved)
  let denied = 0
  await expect(resolveLocalProject(async () => {
    denied++
    throw new Error("Forbidden")
  })).rejects.toThrow("Forbidden")
  expect(denied).toBe(1)
})

test("a confirmed checkout survives missing metadata and never resolves to another clone of the same ID", async () => {
  const view = createRoot((dispose) => {
    const [list, set] = createSignal<ServerSync["data"]["project"]>([])
    return { ...createRegisteredProjects(list), set, dispose }
  })
  const errors: unknown[] = []
  try {
    const a = { id: "shared", worktree: "/a", worktrees: [{ directory: "/a" }], sandboxes: [], time: { created: 1, updated: 1, active: 1 } }
    view.set([a])
    const selected = view.register({ id: "shared", directory: "/b", canonical: "/b" },
      () => Promise.reject(new Error("offline")), (error) => errors.push(error))
    expect(selected.worktree).toBe("/b")
    await Promise.resolve()
    await Promise.resolve()
    expect(errors).toHaveLength(1)
    expect(view.visible().map((p) => p.worktree)).toEqual(["/b", "/a"])
    view.set([a, { ...a, worktree: "/b" }])
    expect(view.visible()).toHaveLength(2)
    view.set([a])
    expect(view.visible().map((p) => p.worktree)).toEqual(["/a"])
  } finally {
    view.dispose()
  }
})

test("a warm project cache does not mask an older in-flight startup read", async () => {
  const [store, setGlobalStore] = createStore<ServerSync["data"]>({
    path: { state: "", config: "", worktree: "", directory: "", home: "" },
    project: [], provider_auth: {}, config: {},
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const gate = Promise.withResolvers<void>()
  let reads = 0
  const project = { list: async () => {
    if (++reads === 1) {
      await gate.promise
      return []
    }
    return [{ id: "b", canonical: "/b", time: { created: 1, updated: 1, active: 1 }, sandboxes: [] }]
  } }
  const query = loadProjectsQuery(ServerScope.local, project)
  try {
    queryClient.setQueryData(query.queryKey, [])
    const pending = queryClient.fetchQuery({ ...query, staleTime: 0 })
    const added = loadProjects({ scope: ServerScope.local, project, queryClient, setGlobalStore, afterRegistration: true })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    gate.resolve()
    await Promise.all([pending, added])
    expect(store.project.map((p) => p.worktree)).toEqual(["/b"])
  } finally {
    queryClient.clear()
  }
})

test("last checkout and hiding are path-specific while multiple clones share a server project", () => {
  const row = { id: "shared", worktree: "/a", worktrees: [{ directory: "/a" }], sandboxes: [], time: { created: 1, updated: 1, active: 1 } }
  const other = { ...row, worktree: "/b" }
  const view = createRoot((dispose) => ({ ...createRegisteredProjects(() => [row, other]), dispose }))
  try {
    view.touch(other)
    expect(view.last("shared")?.worktree).toBe("/b")
    expect(lastUsedCheckout([row, other], view.last("shared"))).toBe(other)
    expect(lastUsedCheckout([row], view.last("shared"))).toBeUndefined()
    expect(view.hide("/a")).toEqual([])
    expect(view.shown(row)).toBe(false)
    expect(view.shown(other)).toBe(true)
    expect(view.last("shared")?.worktree).toBe("/b")
    expect(view.hide("/b")).toEqual(["shared"])
    expect(view.last("shared")).toBeUndefined()
    view.touch(row)
    expect(view.shown(row)).toBe(true)
    expect(view.last("shared")?.worktree).toBe("/a")
  } finally {
    view.dispose()
  }
})
