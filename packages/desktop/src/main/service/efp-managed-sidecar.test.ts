import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { DesktopProvider } from "../efp-provider/service"
import { startEfpManagedSidecar } from "./efp-managed-sidecar"

const cli = [
  'const http = require("node:http")',
  'const readline = require("node:readline")',
  "const input = readline.createInterface({ input: process.stdin })",
  'const httpServer = http.createServer((_, response) => response.end("fixture"))',
  'input.once("line", (line) => {',
  "  const value = JSON.parse(line)",
  "  const args = process.argv.slice(2)",
  '  if (args.join(" ") !== "serve --stdio --efp-desktop-broker --hostname 127.0.0.1 --port 0") process.exit(1)',
  "  if (!/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(value.url) || !/^[a-zA-Z0-9_-]{43}$/.test(value.token)) process.exit(2)",
  '  if (value.revision !== "revision" || value.modelId !== "fixture/chat") process.exit(3)',
  '  if (value.modelIds.join(",") !== "fixture/secondary,fixture/tertiary") process.exit(5)',
  '  if (value.autoModels.standard !== "fixture/secondary") process.exit(6)',
  '  if (value.autoWorkerModels.standard !== "fixture/tertiary") process.exit(7)',
  "  if (Object.values(process.env).includes(value.token)) process.exit(4)",
  '  httpServer.listen(0, "127.0.0.1", () => {',
  '    console.log(JSON.stringify({ url: "http://127.0.0.1:" + httpServer.address().port }))',
  "  })",
  "})",
  'input.once("close", () => { httpServer.close(); httpServer.closeAllConnections() })',
].join("\n")

test("starts the app-owned child with a private bootstrap pipe and retires it at scope exit", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "efp-sidecar-lease-"))
  try {
    const file = path.join(temp, "fixture.cjs")
    await writeFile(file, cli)
    const provider = Layer.succeed(DesktopProvider.Service, {
      read: () => Effect.succeed(null),
      save: () => Effect.fail("unavailable"),
      probe: () => Effect.fail("unavailable"),
      catalog: () => Effect.fail("unavailable"),
      complete: () => Effect.fail("unavailable"),
    })
    const url = await Effect.gen(function* () {
      const owned = yield* startEfpManagedSidecar([process.execPath, file], {
        modelId: "fixture/chat",
        modelIds: ["fixture/secondary", "fixture/tertiary"],
        autoModels: { standard: "fixture/secondary" },
        autoWorkerModels: { standard: "fixture/tertiary" },
        revision: "revision",
      })
      const reachable = yield* Effect.promise(() => fetch(owned.url).then((response) => response.text()))
      expect(reachable).toBe("fixture")
      return owned.url
    }).pipe(Effect.scoped, Effect.provide(provider), Effect.runPromise)
    await expect(fetch(url)).rejects.toThrow()
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
