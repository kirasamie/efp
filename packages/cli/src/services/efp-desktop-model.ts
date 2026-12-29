import {
  efpDesktopAutoModelId,
  efpDesktopEfforts,
  efpDesktopModelUrl,
  efpDesktopProviderId,
  type EfpDesktopAutoModels,
  type EfpDesktopModel,
} from "@opencode/schema/efp-desktop-runtime"
import { Redacted, Schema } from "effect"

type Bootstrap = {
  readonly url: string
  readonly token: Redacted.Redacted<string>
  readonly revision: string
  readonly modelId: string
  readonly modelIds?: ReadonlyArray<string>
  readonly autoModels?: EfpDesktopAutoModels
  readonly autoWorkerModels?: EfpDesktopAutoModels
  readonly autoReviewModels?: EfpDesktopAutoModels
  readonly chatOnly?: true
}

/** Keeps chat and media on separate fixed routes of the authenticated Desktop broker. */
export function createEfpDesktopModel(
  bootstrap: Bootstrap,
  fetch: (url: string, init?: RequestInit) => Promise<Response> = globalThis.fetch,
): EfpDesktopModel {
  const broker = new URL(bootstrap.url)
  if (broker.protocol !== "http:" || broker.hostname !== "127.0.0.1" || !broker.port || broker.origin !== bootstrap.url)
    throw new Error("Invalid EFP model broker origin")
  const expected = efpDesktopModelUrl + "/chat/completions"
  const destination = broker.origin + "/v1/chat/completions"

  /** Only Core's session closure may add local billing IDs. Never copy headers from the model request. */
  const chat = (modelID?: string, session?: string, parent?: string, root?: string) => Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
      if (request.method !== "POST" || request.url !== expected || !request.body)
        throw new Error("EFP model requests must use the approved chat route")
      return fetch(destination, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + Redacted.value(bootstrap.token),
          "Content-Type": "application/json",
          "X-EFP-Profile-Revision": bootstrap.revision,
          ...(modelID !== undefined && { "X-EFP-Model": modelID }),
          ...(session !== undefined && { "X-EFP-Session": session }),
          ...(parent !== undefined && { "X-EFP-Parent": parent }),
          ...(root !== undefined && { "X-EFP-Root": root }),
        },
        redirect: "error",
        signal: request.signal,
        body: request.body,
        // Node and Bun accept this Fetch option for a streaming request body.
        ...{ duplex: "half" as const, proxy: false },
      })
    },
    { preconnect: () => {} },
  )

  return {
    revision: bootstrap.revision,
    modelId: bootstrap.modelId,
    modelIds: bootstrap.modelIds ?? [],
    autoModels: bootstrap.autoModels,
    autoWorkerModels: bootstrap.autoWorkerModels,
    autoReviewModels: bootstrap.autoReviewModels,
    media: bootstrap.chatOnly ? undefined : (body, signal) =>
      fetch(broker.origin + "/v1/efp/media", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + Redacted.value(bootstrap.token),
          "Content-Type": "application/json",
          "X-EFP-Profile-Revision": bootstrap.revision,
        },
        redirect: "error",
        body,
        // Media jobs can outlive Bun's default idle timeout. The broker owns the job deadline.
        signal: AbortSignal.any([signal, AbortSignal.timeout(16 * 60_000)]),
        // The loopback broker token and local attachment must never travel through an ambient HTTP proxy.
        ...{ timeout: false, proxy: false },
      }),
    fetch: chat(),
    fetchForSession: chat,
  }
}

/** Lists only approved physical models and assigned Auto aliases without exposing broker capabilities. */
export function desktopProviderConfig(options: Pick<EfpDesktopModel, "modelId" | "modelIds" | "autoModels" | "media">, policy?: string) {
  const efforts = { low: "Low", standard: "Standard", high: "High" }
  const physical = [options.modelId, ...(options.modelIds ?? [])]
  const aliases = efpDesktopEfforts.flatMap((effort) => {
    const id = options.autoModels?.[effort]
    return id !== undefined && physical.includes(id)
      ? [{ id: efpDesktopAutoModelId(effort), name: "Auto · " + efforts[effort] }]
      : []
  })
  const models = [...physical.map((id) => ({ id, name: id })), ...aliases]
  // Only the project gateway supplies the restrictive Web policy. It cannot replace the broker catalog.
  const restrictions = policy === undefined ? {} : Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
  )(policy)
  return JSON.stringify({
    ...restrictions,
    providers: {
      [efpDesktopProviderId]: {
        name: policy !== undefined && !options.media ? "EFP Web API" : "EFP Desktop API",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: efpDesktopModelUrl },
        models: Object.fromEntries(
          models.map(({ id, name }) => [
            id,
            { name, capabilities: { tools: false, input: ["text"], output: ["text"] } },
          ]),
        ),
      },
    },
  }).replace(/\{(?=(?:env|file):)/g, "\\u007b")
}
