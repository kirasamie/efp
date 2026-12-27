import { retry } from "@opencode/util/retry"
import type { LocationGetOutput } from "@opencode/client/promise"
import type { Project } from "@/runtime/server/types"
import { createComputed, createMemo, createSignal } from "solid-js"
import { pathKey } from "@/workspaces/path-key"

type Resolved = LocationGetOutput["project"]

/** Retry only the idempotent local lookup. A reconnect may have replaced the API client between attempts. */
export function resolveLocalProject(read: () => Promise<LocationGetOutput>) {
  return retry(read, { attempts: 5, delay: 400, maxDelay: 3_000 })
}

/** Server project IDs are shared across clones. Only matching checkout paths acknowledge an open request. */
export function createRegisteredProjects(list: () => readonly Project[]) {
  const [pending, setPending] = createSignal<ReadonlyMap<string, Project>>(new Map())
  const identity = (item: Project) => JSON.stringify([item.id, pathKey(item.worktree)])
  const confirmed = createMemo(() => new Set(list().map(identity)))

  const forget = (match: (project: Project) => boolean) => {
    setPending((entries) => {
      if (!entries.size) return entries
      const next = new Map(entries)
      for (const [key, project] of entries) if (match(project)) next.delete(key)
      return next.size === entries.size ? entries : next
    })
  }

  // A stale or failed inventory must not erase a successfully resolved directory.
  createComputed(() => {
    const keys = confirmed()
    forget((row) => keys.has(identity(row)))
  })

  const visible = createMemo(() => {
    const current = list()
    if (!pending().size) return current
    return [...Array.from(pending().values()).filter((row) => !confirmed().has(identity(row))), ...current]
  })

  /** The selected checkout is authoritative even when another clone already supplied the project's metadata. */
  const register = (resolved: Resolved, refresh: () => Promise<unknown>, failed: (error: unknown) => void) => {
    const { id, directory } = resolved
    const known = list().find((item) => item.id === id && pathKey(item.worktree) === pathKey(directory))
    const row: Project = known ?? {
      id,
      worktree: directory,
      worktrees: [{ directory }],
      sandboxes: [],
      time: { created: 0, updated: 0, active: 0 },
    }
    if (!known) setPending((entries) => new Map(entries).set(identity(row), row))
    void refresh().catch(failed)
    return row
  }

  // The server persists IDs. While two local checkouts share one, disambiguate their actions in this window.
  const [recent, setRecent] = createSignal<string>()
  const [hidden, setHidden] = createSignal<ReadonlySet<string>>(new Set())
  const shown = (row: Project) => !hidden().has(identity(row))
  const touch = (row: Project) => {
    const key = identity(row)
    setRecent(key)
    if (!hidden().has(key)) return
    const next = new Set(hidden())
    next.delete(key)
    setHidden(next)
  }
  const last = (id: string | undefined) => {
    const rows = visible().filter((row) => row.id === id && shown(row))
    return rows.find((row) => identity(row) === recent()) ?? rows[0]
  }
  const hide = (directory: string) => {
    const key = pathKey(directory)
    const matches = visible().filter((row) => pathKey(row.worktree) === key)
    setHidden(new Set([...hidden(), ...matches.map(identity)]))
    forget((row) => pathKey(row.worktree) === key)
    return matches.filter((row) => !visible().some((item) => item.id === row.id && shown(item))).map((row) => row.id)
  }

  return { visible, register, forget, last, touch, shown, hide }
}

/** A session shortcut can restore only the same checkout, even when two clones share a server ID. */
export function lastUsedCheckout(used: readonly Project[], last: Project | undefined) {
  if (!last) return

  return used.find((item) => item.id === last.id && pathKey(item.worktree) === pathKey(last.worktree))
}
