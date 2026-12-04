import { expect, test } from "bun:test"
import { Effect, Redacted } from "effect"
import { createHash } from "node:crypto"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { DesktopTraceSource, desktopTraceSourceLayer, readDesktopTraceConfig } from "./desktop-trace-source"

const sessionId = "ses_traceFixture"
const key = "synthetic-trace-key"
const port = 49181
const timeline = {
  events: [{ kind: "execution.succeeded" as const, occurredAt: 12, sequence: 0 }],
  through: 0,
  more: false,
}
const experimental = "/api/experimental/session/" + sessionId + "/efp-trace"

test("validates the trusted repository and reads only one sanitized trace page over loopback", async () => {
  const temp = await mkdtemp(join(tmpdir(), "efp-trace-source-"))
  try {
    const repo = await realpath(temp)
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true })
      if (result.status !== 0) throw new Error("Could not prepare Git fixture")
      return result.stdout.trim()
    }
    git("init", "--quiet")
    git(
      "-c",
      "user.name=EFP",
      "-c",
      "user.email=efp@example.test",
      "commit",
      "--allow-empty",
      "--no-gpg-sign",
      "-m",
      "fixture",
    )
    const revision = git("rev-parse", "HEAD")
    const repoId = createHash("sha256").update(repo).digest("hex")
    const request = { sessionId, after: null, repoId, revision }
    const calls: string[] = []
    let changed = false
    let invalidTrace = false
    let oversizedTrace = false
    const config = {
      port,
      password: Redacted.make(key),
      fetch: async (target: string, init?: RequestInit) => {
        const url = new URL(target)
        expect(url.origin).toBe("http://127.0.0.1:" + port)
        expect(url.search).not.toContain(key)
        expect(init?.redirect).toBe("error")
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Basic " + Buffer.from("opencode:" + key).toString("base64"),
        )
        calls.push(url.pathname + url.search)
        if (url.pathname === experimental) {
          if (invalidTrace) return Response.json({ ...timeline, raw: "synthetic-secret" })
          if (oversizedTrace) return new Response("x".repeat(130 * 1024))
          return Response.json(timeline)
        }
        return Response.json({
          data: {
            id: sessionId,
            location: { directory: changed && calls.length === 3 ? join(repo, "foreign") : repo },
          },
        })
      },
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        const source = yield* DesktopTraceSource
        expect(yield* source.read(request)).toEqual(timeline)
        expect(calls).toEqual(["/api/session/" + sessionId, experimental + "?limit=50", "/api/session/" + sessionId])

        calls.length = 0
        changed = true
        expect((yield* Effect.flip(source.read(request))).code).toBe("trace-scope-mismatch")
        expect(calls).toHaveLength(3)

        calls.length = 0
        changed = false
        expect((yield* Effect.flip(source.read({ ...request, revision: "f".repeat(40) }))).code).toBe(
          "trace-scope-mismatch",
        )
        expect(calls).toEqual(["/api/session/" + sessionId])

        calls.length = 0
        invalidTrace = true
        expect((yield* Effect.flip(source.read(request))).code).toBe("trace-source-unavailable")
        expect(calls).toHaveLength(2)

        calls.length = 0
        invalidTrace = false
        oversizedTrace = true
        expect((yield* Effect.flip(source.read({ ...request, after: 0 }))).code).toBe("trace-source-unavailable")
        expect(calls.at(-1)).toBe(experimental + "?limit=50&after=0")
      }).pipe(Effect.provide(desktopTraceSourceLayer(config, repo))),
    )
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test("reads only a numeric local listener port and redacts its password", () => {
  const config = readDesktopTraceConfig({
    EFP_WORKFLOW_OPENCODE_PORT: String(port),
    EFP_WORKFLOW_OPENCODE_PASSWORD: key,
  })
  expect(config?.port).toBe(port)
  expect(String(config?.password)).not.toContain(key)
  expect(readDesktopTraceConfig({ EFP_WORKFLOW_OPENCODE_PORT: "https://127.0.0.1:49181" })).toBeUndefined()
  expect(
    readDesktopTraceConfig({ EFP_WORKFLOW_OPENCODE_PORT: "65536", EFP_WORKFLOW_OPENCODE_PASSWORD: key }),
  ).toBeUndefined()
})
