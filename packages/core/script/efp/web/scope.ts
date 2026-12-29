import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { FileSystem } from "@opencode/schema/filesystem"
import { efpDesktopVideoResumeCommand, isEfpVideoResume } from "@opencode/schema/efp-desktop-runtime"
import { Option, Predicate, Schema } from "effect"

const directory = "location[directory]"
const keys = new Set([
  directory,
  "directory",
  "path",
  "query",
  "type",
  "types",
  "limit",
  "search",
  "order",
  "cursor",
  "parentID",
  "project",
  "projectID",
  "subpath",
  "archived",
  "mode",
  "base",
  "context",
  "untracked",
  "from",
  "to",
  "timezone",
  "tools",
  "after",
  "message",
  "resume",
  "sessionID",
  "descendants",
  "kind",
  "status",
])
const createInput = Schema.decodeUnknownOption(FileSystem.CreateInput, { onExcessProperty: "error" })
const updateInput = Schema.decodeUnknownOption(FileSystem.UpdateInput, { onExcessProperty: "error" })
const attachments = Schema.is(Schema.Array(Schema.Struct({ uri: Schema.String })))

/** Require a literal project choice. Resolving an alias must not silently change the active root. */
function selected(root: string, value: unknown) {
  return (
    typeof value === "string" &&
    path.isAbsolute(value) &&
    path.normalize(value) === root &&
    !value.split(/[\\/]/).includes("..")
  )
}

/** A containing checkout would otherwise let agent tools treat siblings as internal directories. */
export function projectRoot(root: string, value: unknown) {
  return (
    Predicate.isObject(value) &&
    selected(root, value.directory) &&
    Predicate.isObject(value.project) &&
    selected(root, value.project.directory) &&
    selected(root, value.project.canonical)
  )
}

/** Reject alternate streams, UNC/device paths, reserved basenames and ambiguous Windows components. */
function safeName(value: string) {
  return (
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !/[\u0000-\u001f:"<>|?*]|[. ]$/.test(value) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[\d¹²³])(?:\..*)?$/i.test(value)
  )
}

/** Verify the current filesystem, including every parent of a yet-to-be-created entry. */
async function localEntry(root: string, input: string, mode: "list" | "file" | "create") {
  if (mode === "list" && (input === "." || input === "" || selected(root, input))) return true
  if (path.isAbsolute(input) && mode !== "list") return false
  if (/^[\\/]{2}|^[a-z]:[^\\/]/i.test(input) || input.split(/[\\/]/).includes("..")) return false
  if (process.platform !== "win32" && input.includes("\\")) return false
  const target = path.resolve(root, input)
  const relative = path.relative(root, target)
  if (path.isAbsolute(relative) || !relative.split(path.sep).every(safeName)) return false

  const existing = mode === "create" ? path.dirname(target) : target
  if ((await realpath(existing)) !== existing) return false
  if (mode !== "create") return true
  const entry = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return
    throw error
  })
  return !entry?.isSymbolicLink()
}

/** Reapply filesystem confinement to file: prompt attachments, which use the session file reader. */
async function localAttachments(root: string, files: unknown) {
  if (!attachments(files) || files.length > 64) return false
  for (const { uri } of files) {
    if (uri.startsWith("data:") || uri.startsWith("media:")) continue
    const url = new URL(uri)
    if (url.protocol !== "file:" || url.host || !(await localEntry(root, fileURLToPath(url), "list"))) return false
  }
  return true
}

/** The CLI also owns a separate data directory for each canonical project. */
export async function inWorkspace(root: string, request: Request, url: URL, body: Record<string, unknown>) {
  const route = url.pathname
  const query = url.searchParams
  const seen = new Set<string>()
  for (const [key, value] of query) {
    if (!keys.has(key) || (seen.has(key) && key !== "types")) return false
    const startup = request.method === "GET" && key === directory && !value &&
      (route === "/api/location" || route === "/api/vcs")
    if (!startup && (key === directory || key === "directory") && !selected(root, value)) return false
    if (key === "base" && (!/^[\w][\w./-]*$/.test(value) || value.includes(".."))) return false
    seen.add(key)
  }
  const header = request.headers.get("x-opencode-directory")
  if (header !== null && !selected(root, decodeURIComponent(header))) return false

  if (!route.endsWith("/interrupt") && (await realpath(root)) !== root) return false
  if (request.method === "POST" && route.endsWith("/command")) {
    if (Array.isArray(body) || body.name !== efpDesktopVideoResumeCommand || body.text !== "") return false
    for (const key of query.keys()) if (key !== directory && key !== "directory") return false
    for (const [key, value] of Object.entries(body)) {
      if (key === "name" || key === "text" || (key === "delivery" && value === "steer")) continue
      if (!["files", "agents", "skills"].includes(key) || !Array.isArray(value) || value.length) return false
    }
    return true
  }
  // Only the sidecar may resolve the files for a protected media undo. No paths or history-only resets from Web.
  if (/^\/api\/session\/ses_[\w-]+\/revert\/stage$/.test(route)) {
    return Object.keys(body).length === 1 && typeof body.messageID === "string" && /^msg_[\w-]{1,128}$/.test(body.messageID)
  }
  if (/^\/api\/session\/ses_[\w-]+\/revert(?:\/commit)?$/.test(route) ||
      /^\/api\/experimental\/session\/ses_[\w-]+\/wait$/.test(route)) {
    return !Array.isArray(body) && Object.keys(body).length === 0
  }
  if (route === "/api/fs/list") return localEntry(root, query.get("path") ?? ".", "list")
  if (route === "/api/fs/find") {
    const term = query.get("query") ?? ""
    return !path.win32.isAbsolute(term) && !term.includes(":") && !term.split(/[\\/]/).includes("..")
  }
  if (route.startsWith("/api/fs/read/")) {
    return localEntry(root, decodeURIComponent(route.slice("/api/fs/read/".length)), "file")
  }
  if (route === "/api/experimental/fs/watch") {
    return typeof body.path === "string" && localEntry(root, body.path, "file")
  }
  if (route === "/api/experimental/fs/create" || route === "/api/experimental/fs/update") {
    const file = query.get("path")
    const create = route.endsWith("/create")
    if (!query.has(directory) || !file || Object.keys(body).length !== 1) return false
    if (create ? Option.isNone(createInput(body.payload)) : Option.isNone(updateInput(body.payload))) return false
    return localEntry(root, file, create ? "create" : "file")
  }
  if (route.startsWith("/api/vcs/")) {
    const git = path.join(root, ".git")
    return (await lstat(git)).isDirectory() && (await realpath(git)) === git
  }
  if ("permissions" in body || "parentID" in body || "workspaceID" in body) return false
  if ("location" in body) {
    if (
      route !== "/api/session" ||
      !Predicate.isObject(body.location) ||
      Object.keys(body.location).length !== 1 ||
      !selected(root, body.location.directory)
    )
      return false
  }
  if (route.endsWith("/prompt")) {
    if (typeof body.text === "string" && isEfpVideoResume(body.text)) return false
    if (body.skills !== undefined && (!Array.isArray(body.skills) || body.skills.length)) return false
    if (body.files !== undefined) return localAttachments(root, body.files)
  }
  return true
}

/** Session parents may inherit a different location. Only this gateway supplies location and permission rules. */
export function sessionBody(root: string, body: Record<string, unknown>) {
  return {
    ...body,
    location: { directory: root },
    permissions: [
      { action: "external_directory", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "ask" },
      { action: "edit", resource: "*", effect: "ask" },
    ],
  }
}
