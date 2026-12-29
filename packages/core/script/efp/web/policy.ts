import { Predicate, Struct } from "effect"
import { efpDesktopVideoResumeCommand } from "@opencode/schema/efp-desktop-runtime"

const read = new Set([
  "/api/info",
  "/api/experimental/automation",
  "/api/worktree",
  "/api/shell",
  "/api/event",
  "/api/project",
  "/api/location",
  "/api/config",
  "/api/agent",
  "/api/model",
  "/api/model/default",
  "/api/provider",
  "/api/integration",
  "/api/command",
  "/api/skill",
  "/api/mcp",
  "/api/mcp/resource",
  "/api/websearch/provider",
  "/api/reference",
  "/api/permission/request",
  "/api/permission/saved",
  "/api/form",
  "/api/experimental/usage/limits",
  "/api/experimental/flag",
  "/api/experimental/session/stats",
  "/api/experimental/job",
  "/api/session",
  "/api/session/active",
  "/api/fs/list",
  "/api/fs/find",
])

/** Only expose client operations needed by the local editor and chat. */
export function videoCommandRoute(method: string, path: string) {
  return method === "POST" && /^\/api\/session\/ses_[\w-]+\/command$/.test(path)
}

export function webRoute(method: string, path: string, desktop = false) {
  if (desktop && videoCommandRoute(method, path)) return true
  switch (method) {
    case "GET":
      return (
        read.has(path) ||
        /^\/api\/(?:agent|provider|integration)\/[\w.-]+$/.test(path) ||
        /^\/api\/vcs(?:\/(?:status|base|branch|diff))?$/.test(path) ||
        /^\/api\/session\/ses_[\w-]+(?:\/(?:context|diff|inbox|(?:message|permission|form)(?:\/[\w-]+)?))?$/.test(
          path,
        ) ||
        /^\/api\/experimental\/session\/ses_[\w-]+\/efp-trace$/.test(path) ||
        /^\/api\/experimental\/media\/[a-f0-9]{64}$/.test(path) ||
        /^\/api\/session\/global\/form(?:\/frm_[\w-]+)?$/.test(path) ||
        path.startsWith("/api/fs/read/")
      )
    case "POST":
      return (
        path === "/api/session" ||
        path === "/api/worktree/refresh" ||
        /^\/api\/experimental\/fs\/(?:create|update|watch)$/.test(path) ||
        /^\/api\/integration\/[\w.-]+\/connect\/key$/.test(path) ||
        /^\/api\/session\/ses_[\w-]+\/(?:prompt|agent|model|interrupt|view|compact)$/.test(path) ||
        /^\/api\/experimental\/session\/ses_[\w-]+\/wait$/.test(path) ||
        /^\/api\/session\/ses_[\w-]+\/revert\/(?:stage|commit)$/.test(path) ||
        /^\/api\/session\/global\/form\/frm_[\w-]+\/reply$/.test(path) ||
        /^\/api\/session\/ses_[\w-]+\/(?:permission|form)\/[\w-]+\/reply$/.test(path)
      )
    case "PATCH":
      return /^\/api\/session\/ses_[\w-]+$/.test(path)
    case "DELETE":
      return (
        path === "/api/experimental/fs/watch" ||
        /^\/api\/session\/ses_[\w-]+\/revert$/.test(path) ||
        /^\/api\/session\/global\/form\/frm_[\w-]+$/.test(path) ||
        /^\/api\/session\/ses_[\w-]+\/(?:inbox|form)\/[\w-]+$/.test(path)
      )
    default:
      return false
  }
}

/** These startup resources have no corresponding write capability in the browser. */
export function webStartup(route: string, root: string, desktop = false) {
  if (desktop && route === "/api/command") return {
    location: { directory: root },
    data: [{ name: efpDesktopVideoResumeCommand, description: "Retrieve a video already requested in this chat with Desktop confirmation." }],
  }
  if (route === "/api/experimental/automation") return { data: [] }
  if (route === "/api/worktree") return []
  if (route === "/api/shell") return { location: { directory: root }, data: [] }
  if (route === "/api/config") return []
  if (route === "/api/mcp/resource") return { location: { directory: root }, data: { resources: [], templates: [] } }
  if (["/api/skill", "/api/reference", "/api/command", "/api/mcp"].includes(route)) {
    return { location: { directory: root }, data: [] }
  }
}

/** Authentication prompts may contain private defaults or links supplied by a provider. */
function keyMethod(method: Record<string, unknown>) {
  const form = Array.isArray(method.form)
    ? method.form
        .filter(Predicate.isObject)
        .filter((field) => !field.hidden && field.type !== "external")
        .map((field) =>
          Struct.pick(field, [
            "type",
            "key",
            "title",
            "description",
            "placeholder",
            "required",
            "options",
            "when",
            "minimum",
            "maximum",
            "minItems",
            "maxItems",
            "custom",
          ]),
        )
    : []
  return { ...Struct.pick(method, ["type", "label"]), form: form.length ? form : undefined }
}

/** Positive selection prevents new provider options from becoming browser-visible by default. */
function publicEntry(group: string, entry: unknown) {
  if (!Predicate.isObject(entry)) return
  switch (group) {
    case "model":
      return {
        ...Struct.pick(entry, [
          "id",
          "modelID",
          "providerID",
          "canonical",
          "type",
          "family",
          "name",
          "package",
          "capabilities",
          "experimental",
          "time",
          "cost",
          "status",
          "enabled",
          "limit",
        ]),
        variants: Array.isArray(entry.variants)
          ? entry.variants.filter(Predicate.isObject).map((variant) => Struct.pick(variant, ["id"]))
          : [],
      }
    case "provider":
      return Struct.pick(entry, ["id", "canonical", "integrationID", "name", "activation", "package"])
    case "agent":
      return {
        ...Struct.pick(entry, [
          "id",
          "name",
          "model",
          "description",
          "mode",
          "hidden",
          "color",
          "steps",
          "permissions",
        ]),
        request: { settings: {}, headers: {}, body: {} },
      }
    case "integration":
      return {
        ...Struct.pick(entry, ["id", "name"]),
        methods: Array.isArray(entry.methods)
          ? entry.methods
              .filter(Predicate.isObject)
              .filter((method) => method.type === "key")
              .map(keyMethod)
          : [],
        connections: Array.isArray(entry.connections)
          ? entry.connections
              .filter(Predicate.isObject)
              .map((connection) => Struct.pick(connection, ["type", "id", "label", "method", "name"]))
          : [],
      }
  }
}

/** Return a browser-safe catalog while preserving the original location response shape. */
export function webCatalog(path: string, root: string, body: unknown) {
  const group = path.split("/")[2]
  if (group === "project" && Array.isArray(body)) {
    return body
      .filter(Predicate.isObject)
      .filter((entry) => entry.canonical === root)
      .map((entry) => ({ ...Struct.pick(entry, ["id", "canonical", "vcs", "name", "time"]), sandboxes: [] }))
  }
  if (!Predicate.isObject(body)) return
  if (group === "info")
    return { version: body.version, pid: 0, paths: { tmp: "" }, urls: [], capabilities: { persistentPty: false } }
  return {
    location: { directory: root },
    data: Array.isArray(body.data) ? body.data.map((item) => publicEntry(group, item)) : publicEntry(group, body.data),
  }
}
