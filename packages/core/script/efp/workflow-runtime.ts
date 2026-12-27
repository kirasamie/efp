import { Effect, Layer } from "effect"
import { CodeRuntime, CodeRuntimeError } from "./workflow/code-runtime"

/** Load the embedded SDK only for an authorized attempt, outside the Core library dependency graph. */
export const codeRuntimeLayer = Layer.succeed(CodeRuntime, {
  open: (config, options, host) => Effect.tryPromise({
    try: () => import("./workflow-host"),
    catch: () => new CodeRuntimeError({ code: "opencode-unavailable" }),
  }).pipe(Effect.flatMap(({ openCodeAgent }) => openCodeAgent(config, options, host))),
})
