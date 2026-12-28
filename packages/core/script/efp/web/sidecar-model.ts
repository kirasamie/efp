import type { ConfigPolicy } from "@opencode/schema/config/policy"
import { Provider } from "@opencode/schema/provider"
import { efpDesktopProviderId } from "@opencode/schema/efp-desktop-runtime"
import { randomBytes } from "node:crypto"

export interface WebModel {
  readonly baseURL: string
  readonly id: string
  readonly tools?: boolean
}

const providerID = "efp-web-local"

/** Accept explicit loopback targets only. Model IDs become configuration keys and must stay literal. */
function chatURL(model: WebModel) {
  const url = URL.parse(model.baseURL)
  if (
    !url ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") ||
    !Number(url.port) ||
    !/^\/[\w./~-]*$/.test(url.pathname) ||
    (model.baseURL !== url.origin && model.baseURL !== url.origin + url.pathname) ||
    typeof model.id !== "string" ||
    !model.id ||
    model.id.length > 256 ||
    model.id.trim() !== model.id ||
    /[#{}\p{Cc}]/u.test(model.id) ||
    ["__proto__", "prototype", "constructor"].includes(model.id) ||
    (model.tools !== undefined && typeof model.tools !== "boolean")
  ) {
    throw new Error("Invalid EFP Web loopback model settings")
  }
  return url.href.replace(/\/+$/, "") + "/chat/completions"
}

/** Keep the compatible provider's default redirect behavior behind a single private, fixed-destination POST. */
export function startModelRelay(model: WebModel) {
  const destination = chatURL(model)
  const route = "/" + randomBytes(32).toString("base64url") + "/v1"
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    development: false,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (
        request.method !== "POST" ||
        url.hostname !== "127.0.0.1" ||
        url.pathname !== route + "/chat/completions" ||
        url.search ||
        !request.body
      ) {
        return new Response(null, { status: 404 })
      }
      try {
        const response = await globalThis.fetch(destination, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          signal: request.signal,
          body: request.body,
          ...{ duplex: "half" as const, proxy: false },
        })
        if (!response.ok) {
          await response.body?.cancel()
          return new Response(null, { status: response.status })
        }
        return new Response(response.body, {
          headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
        })
      } catch {
        return new Response(null, { status: 502 })
      }
    },
    error: () => new Response(null, { status: 502 }),
  })
  let closing: Promise<void> | undefined
  return {
    model: { ...model, baseURL: server.url.origin + route },
    close: () => (closing ??= server.stop(true)),
  }
}

/** The CLI matches the last applicable policy in a document. Only the local model may override a blanket deny. */
function access(model?: WebModel, shared = false) {
  const policies: ConfigPolicy.Info[] = []
  for (const action of ["integration.connect", "integration.use", "provider.use"] as const) {
    policies.push({ action, resource: model || shared ? "*" : Provider.ID.opencode, effect: "deny" })
    if ((model || shared) && action !== "integration.connect")
      policies.push({ action, resource: shared ? efpDesktopProviderId : providerID, effect: "allow" })
  }
  for (const action of ["plugin.use", "skill.use", "mcp.use", "websearch.use"] as const) {
    policies.push({ action, resource: "*", effect: "deny" })
  }
  for (const resource of ["websearch:*", "webfetch:*", "external_directory:*"]) {
    policies.push({ action: "tool.use", resource, effect: "deny" })
  }
  if (model && !model.tools) policies.push({ action: "tool.use", resource: "*", effect: "deny" })
  return policies
}

/** Keep the bundled API catalog, but exclude discovery, remote configuration and dynamic SDK loaders. */
export function webConfig(model?: WebModel, shared = false) {
  return JSON.stringify({
    update: "disable",
    share: "disabled",
    automations: false,
    formatter: false,
    lsp: false,
    plugins: [
      "-opencode.provider.*",
      "-opencode.websearch.*",
      "-opencode.tool.webfetch",
      "-opencode.tool.websearch",
      "-opencode.wellknown",
      "-opencode.browser",
    ],
    policies: access(model, shared),
    permissions: [
      { action: "external_directory", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "ask" },
      { action: "edit", resource: "*", effect: "ask" },
    ],
    model: model && { providerID, model: model.id },
    providers: model && {
      [providerID]: {
        name: "EFP Web",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: model.baseURL },
        models: {
          [model.id]: {
            name: model.id,
            capabilities: { tools: model.tools === true, input: ["text"], output: ["text"] },
          },
        },
      },
    },
  })
}
