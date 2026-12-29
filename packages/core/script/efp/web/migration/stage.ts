import { Context, Effect, Layer, Schema } from "effect"
import type { Transcript } from "./history"
import { projectRoot } from "../scope"
import { startWebSidecar } from "../sidecar"
import { Blocked, requireSafe } from "./storage"

interface Input {
  root: string
  home: string
  sessions: readonly Transcript[]
}

/** Stage the selected text through the real SessionTransfer and event projectors in a fresh private profile. */
export class Staging extends Context.Service<
  Staging,
  {
    readonly prepare: (input: Input) => Effect.Effect<void, Blocked>
  }
>()("EFP/Web/Migration/Staging") {}

const decodeImported = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Struct({
      id: Schema.String,
      projectID: Schema.String,
      location: Schema.Struct({ directory: Schema.String }),
    }),
  }),
)

/** The loopback server and credential exist only for this batch. Never proxy import through the Web gateway. */
async function prepare(input: Input, signal: AbortSignal) {
  const service = await startWebSidecar({ root: input.root, home: input.home })
  const fetchLocal = async (route: string, body?: string) => {
    const url = new URL(route, service.endpoint)
    url.searchParams.set("location[directory]", input.root)
    const result = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      body,
      headers: { authorization: service.authorization, "content-type": "application/json" },
      redirect: "error",
      proxy: false,
      credentials: "omit",
      signal: AbortSignal.any([signal, service.signal, AbortSignal.timeout(60_000)]),
    })
    if (!result.ok) {
      await result.body?.cancel()
      throw new Blocked({ message: "Штатный CLI отклонил подготовку истории. Общий профиль не изменён." })
    }
    return result.json()
  }
  try {
    requireSafe(projectRoot(input.root, await fetchLocal("/api/location")), "Выберите основной корень проекта.")
    for (const session of input.sessions) {
      const result = decodeImported(
        await fetchLocal(
          "/api/experimental/session/import",
          JSON.stringify({ ...session, location: session.info.location }),
        ),
      )
      requireSafe(
        result.data.id === session.info.id &&
          result.data.projectID === session.info.projectID &&
          result.data.location.directory === input.root,
        "Привязка сессии к проекту изменилась. Перенос остановлен.",
      )
    }
  } finally {
    await service.close()
  }
}

/** Connect the local implementation only at the CLI boundary. No retry after an unknown write outcome. */
export const staging = Layer.succeed(Staging, {
  prepare: (input) =>
    Effect.tryPromise({
      try: (signal) => prepare(input, signal),
      catch: (error) =>
        error instanceof Blocked ? error : new Blocked({ message: "Не удалось подготовить изолированную копию." }),
    }),
})
