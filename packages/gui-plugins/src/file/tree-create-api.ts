import type { OpenCodeClient } from "@opencode/client/promise"
import { Context, Effect, Layer, Predicate } from "effect"
import type { CreateResult, Entry } from "./tree-create-machine"

type Failure = Exclude<CreateResult, "created" | "exists">

/** One exclusive write in a workspace bound by the caller. */
export class EntryWriter extends Context.Service<
  EntryWriter,
  {
    /** Never replace a file or retry a write with an uncertain outcome. */
    create: (entry: Entry) => Effect.Effect<"created" | "exists", Failure>
  }
>()("Workspace/EntryWriter") {}

/** A missing response does not imply the server failed to create the entry. */
function failure(cause: Error["cause"]): Failure {
  if (Predicate.hasProperty(cause, "status") && Predicate.isNumber(cause.status)) {
    if (cause.status === 429) return "limited"

    if (cause.status >= 400 && cause.status < 500) return "failed"
  }

  return "unknown"
}

/** Bind the managed client and directory for the lifetime of a single submission. */
export function entryWriterLayer(client: OpenCodeClient, directory: string) {
  return Layer.succeed(EntryWriter, {
    create: (entry) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await client.experimental.file.create(
            {
              location: { directory },
              path: entry.path,
              payload: { kind: entry.kind },
            },
            { signal },
          )

          return response.data.status
        },
        catch: (error) => failure(error instanceof Error && error.cause ? error.cause : error),
      }),
  })
}

/** Resolve one request to its UI outcome. Interruption belongs to the calling view. */
export const createEntry = Effect.fn("Workspace.createEntry")(function* (entry: Entry) {
  const writer = yield* EntryWriter

  return yield* writer.create(entry).pipe(Effect.catch((reason) => Effect.succeed(reason)))
})
