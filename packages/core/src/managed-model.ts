export * as ManagedModel from "./managed-model.js"

import {
  efpDesktopAutoEffort,
  efpDesktopModelUrl,
  efpDesktopProviderId,
  type EfpDesktopEffort,
  type EfpDesktopModel,
} from "@opencode/schema/efp-desktop-runtime"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Option } from "effect"

/** Supplies only the transport and routing choices approved by the host. */
interface Connection {
  readonly revision: string
  readonly baseURL: string
  readonly fetch: typeof globalThis.fetch
  readonly fetchForSession?: EfpDesktopModel["fetchForSession"]
  readonly media?: EfpDesktopModel["media"]
  readonly permits: (id: string, variant?: string) => boolean
  readonly route: (effort: EfpDesktopEffort) => {
    readonly decision?: string
    readonly worker?: string
    readonly review?: string
  }
}

/** Behavior applied to managed references even when their host connection is missing. */
interface Capabilities {
  readonly transportPackage: string
  readonly exactSelection: boolean
  readonly auxiliaryTitle: boolean
  readonly sessionCompaction: boolean
  readonly revisionRequired: boolean
  readonly autoEffort: (id: string) => EfpDesktopEffort | undefined
  readonly connection?: Connection
}

/** Configures runtime model behavior independently of provider catalog metadata. */
export interface Policy {
  readonly active: boolean
  readonly forProvider: (providerID?: string) => Capabilities | undefined
}

/** Trusted composition input for managed models. */
export class Service extends Context.Service<Service, Policy>()("opencode/ManagedModel") {}

/** Registers the Desktop broker and retains recognition of its persisted model references. */
export function desktopPolicy(model?: EfpDesktopModel): Policy {
  const capabilities: Capabilities = {
    transportPackage: "@opencode/ai/providers/openai-compatible",
    exactSelection: true,
    auxiliaryTitle: false,
    sessionCompaction: true,
    revisionRequired: true,
    autoEffort: efpDesktopAutoEffort,
    ...(model && {
      connection: {
        revision: model.revision,
        baseURL: efpDesktopModelUrl,
        fetch: model.fetch,
        fetchForSession: model.fetchForSession,
        media: model.media,
        permits: (id, variant) =>
          (id === model.modelId || model.modelIds?.includes(id) === true) &&
          (variant === undefined || variant === "default"),
        route: (effort) => ({
          decision: model.autoModels?.[effort],
          worker: model.autoWorkerModels?.[effort],
          review: model.autoReviewModels?.[effort],
        }),
      },
    }),
  }
  return {
    active: model !== undefined,
    forProvider: (providerID) => (providerID === efpDesktopProviderId ? capabilities : undefined),
  }
}

const disconnected = desktopPolicy()

/** Resolves the installed policy while keeping managed references closed in isolated layers. */
export const policy = Effect.serviceOption(Service).pipe(Effect.map(Option.getOrElse(() => disconnected)))

/** Supplies the inert policy unless the host explicitly registers a managed connection. */
export const node = makeGlobalNode({ service: Service, layer: Layer.succeed(Service, disconnected), deps: [] })
