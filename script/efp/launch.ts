import { existsSync, mkdirSync, statSync } from "node:fs"
import { resolve } from "node:path"

/** Builds the optional provider configuration and rejects incomplete credentials. */
export function providerConfig(env: NodeJS.ProcessEnv) {
  const { AI_API_PROVIDER: provider, AI_API_BASE_URL: baseUrl, AI_API_KEY: key, AI_MODEL_ID: model } = env
  if (!provider && !baseUrl && !model && !key) return undefined
  if (!provider?.trim() || !baseUrl?.trim() || !key?.trim() || !model?.trim()) {
    throw new Error("Configure AI_API_PROVIDER, AI_API_BASE_URL, AI_MODEL_ID and AI_API_KEY together.")
  }
  const endpoint = URL.parse(baseUrl.trim())
  if (
    !endpoint ||
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("AI_API_BASE_URL must be an HTTPS URL without credentials, query or fragment.")
  }
  return {
    model: "efp/selected",
    providers: {
      efp: {
        env: ["AI_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: endpoint.href.replace(/\/+$/, "") },
        models: { selected: { modelID: model.trim() } },
      },
    },
  }
}

if (import.meta.main) {
  const repo = resolve(import.meta.dir, "../..")
  const root = process.env.EFP_WORKSPACE_ROOT ?? repo
  const local = resolve(root, ".local")
  const args = Bun.argv.slice(2)
  const preview = resolve(root === repo ? local : root, "preview")
  if (!args.length) mkdirSync(preview, { recursive: true })
  if (args.length > 1) throw new Error("Pass a single workspace directory.")
  const dir = args.length ? resolve(args[0]) : preview
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error("Workspace directory does not exist.")
  const config = providerConfig(process.env)
  const env = { ...process.env }
  for (const name of ["DATA", "CONFIG", "STATE", "CACHE"]) {
    env[`XDG_${name}_HOME`] = resolve(local, name.toLowerCase())
  }
  if (config) env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
  const child = Bun.spawn([process.execPath, "run", "dev", "--standalone", dir], {
    cwd: repo, env, stdin: "inherit", stdout: "inherit", stderr: "inherit",
  })
  process.exitCode = await child.exited
}
