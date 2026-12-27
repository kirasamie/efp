import { expect, test } from "bun:test"
import { Effect } from "effect"
import { catalogModels } from "./transport"

function catalog(data: readonly object[]) {
  return Effect.runPromise(catalogModels(async () => Response.json({ data }), "http://127.0.0.1/models", undefined))
}

test("equivalent catalog entries keep the first display order and validated provider limits", async () => {
  const row = (inputs: string[], efforts: string[]) => ({
    id: "shared",
    architecture: { input_modalities: inputs, output_modalities: ["text"] },
    top_provider: {
      capabilities: { tools: { status: "supported" }, reasoning_effort: { status: "supported", values: efforts } },
      context_length: 2048,
      max_completion_tokens: 128,
    },
    context_length: 1024,
    max_completion_tokens: 64,
  })

  const models = await catalog([
    row(["text", "image"], ["low", "high"]),
    row(["image", "text"], ["high", "low"]),
  ])

  expect(models).toHaveLength(1)
  expect(models[0]).toMatchObject({
    inputModalities: ["text", "image"],
    capabilities: { tools: "supported", reasoningEffortValues: ["low", "high"] },
    contextLength: 2048,
    maxCompletionTokens: 128,
  })
})

test("a conflicting ID stays manual even when a third row repeats an earlier claim", async () => {
  const row = (status: string) => ({ id: "manual", top_provider: { capabilities: { tools: { status } } } })
  expect(await catalog([row("supported"), row("rejected"), row("supported")])).toEqual([
    { id: "manual", conflicting: true },
  ])
})

test("bad limits fall back to valid top-level values or stay absent", async () => {
  expect(await catalog([
    { id: "bad", context_length: -1, max_completion_tokens: Number.MAX_SAFE_INTEGER + 1 },
    {
      id: "fallback",
      top_provider: { context_length: 0, max_completion_tokens: 0.5 },
      context_length: 500,
      max_completion_tokens: 123,
    },
  ])).toEqual([{ id: "bad" }, { id: "fallback", contextLength: 500, maxCompletionTokens: 123 }])
})
