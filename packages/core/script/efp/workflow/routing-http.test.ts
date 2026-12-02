import {
  WorkflowRoutingCatalog,
  WorkflowRoutingDecision,
  type WorkflowRoutingPreview,
  type WorkflowRoutingProfile,
} from "@opencode/schema/efp-routing"
import { expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startWorkflowServer } from "../workflow-server"

const origin = "http://127.0.0.1:4176"
const clientHeaders = { "X-EFP-Client": "workflow" }
const commandHeaders = { ...clientHeaders, origin, "content-type": "application/json" }
const catalogPath = "/api/efp/routing/catalog"
const previewPath = "/api/efp/routing/preview"
const privateTask = "Fix the failing unit test in catalog-fixture.ts"
const privateProfileFile = "profile-file-name-must-not-leak.json"
const malformedProfileMarker = "fixture-private-profile-payload"
const fixtureKey = "synthetic-routing-fixture"
const lightModel = { providerId: "fixture", modelId: "fixture/light" }
const strongModel = { providerId: "fixture", modelId: "fixture/strong" }
const low = { task: privateTask, selection: { mode: "auto", effort: "low" } } satisfies WorkflowRoutingPreview
const standard = { ...low, selection: { mode: "auto", effort: "standard" } } satisfies WorkflowRoutingPreview
const decodeCatalog = Schema.decodeUnknownSync(WorkflowRoutingCatalog, { onExcessProperty: "error" })
const decodeDecision = Schema.decodeUnknownSync(WorkflowRoutingDecision, { onExcessProperty: "error" })

/** Provides separate model identities and class pins for the same workflow roles. */
function profile(version: string, strongAvailable = true): WorkflowRoutingProfile {
  const low = [
    { role: "decision", model: lightModel, modelClass: "light" },
    { role: "developer", model: lightModel, modelClass: "light" },
    { role: "researcher", model: lightModel, modelClass: "light" },
    { role: "reviewer", model: lightModel, modelClass: "light" },
  ] as const
  const standard = [
    ...low.filter((assignment) => assignment.role !== "decision"),
    { role: "decision", model: strongModel, modelClass: "strong" },
  ] as const
  return {
    version,
    models: [
      {
        ...lightModel,
        roleClasses: { decision: "light", developer: "light", researcher: "light", reviewer: "light" },
        available: true,
        reasoningEfforts: [],
      },
      {
        ...strongModel,
        roleClasses: { decision: "strong" },
        available: strongAvailable,
        reasoningEfforts: ["medium"],
      },
    ],
    auto: { low, standard, high: standard },
  }
}

/** Opens a loopback server and prevents a configuration regression from calling any model. */
async function withServer(root: string, profilePath: string | undefined, run: (url: URL) => Promise<void>) {
  let outboundCalls = 0
  const dbPath = join(root, "workflow.sqlite")
  expect(existsSync(dbPath)).toBe(false)
  const server = startWorkflowServer(0, undefined, {
    webOrigin: origin,
    dbPath,
    routingProfilePath: profilePath,
    providerConfig: {
      provider: "fixture",
      model: lightModel.modelId,
      endpoint: "https://provider.example.test/v1/chat/completions",
      key: Redacted.make(fixtureKey),
    },
    providerOptions: {
      fetch: async () => {
        outboundCalls++
        throw new Error("Routing preview must not contact a provider")
      },
    },
  })
  try {
    await run(server.url)
    expect(outboundCalls).toBe(0)
    expect(existsSync(dbPath)).toBe(false)
  } finally {
    await server.stop(true)
  }
}

/** Sends the supplied body through the normal POST route and its input decoder. */
function preview(url: URL, input: unknown, headers: RequestInit["headers"] = commandHeaders) {
  return fetch(new URL(previewPath, url), { method: "POST", headers, body: JSON.stringify(input) })
}

/** Reads the strict catalog DTO through the normal route. */
async function readCatalog(url: URL) {
  const response = await fetch(new URL(catalogPath, url), { headers: clientHeaders })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  const body: unknown = await response.json()
  const serialized = JSON.stringify(body)
  for (const marker of [privateProfileFile, malformedProfileMarker, fixtureKey]) {
    expect(serialized).not.toContain(marker)
  }
  return decodeCatalog(body)
}

/** Checks a real preview response without leaking the original task or local profile path. */
async function readDecision(response: Response) {
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  const body: unknown = await response.json()
  const serialized = JSON.stringify(body)
  for (const marker of [privateTask, privateProfileFile, malformedProfileMarker, fixtureKey]) {
    expect(serialized).not.toContain(marker)
  }
  return decodeDecision(body)
}

test("previews automatic and manual routes from the same immutable service snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "efp-routing-http-"))
  const profilePath = join(root, privateProfileFile)
  try {
    const first = profile("fixture-v1")
    await writeFile(profilePath, JSON.stringify(first))
    await withServer(root, profilePath, async (url) => {
      expect(await readCatalog(url)).toEqual({ status: "ready", profileVersion: first.version, models: first.models })
      const autoLow = await readDecision(await preview(url, low))
      expect(autoLow).toMatchObject({
        kind: "planned",
        profileVersion: first.version,
        intent: "code-change",
        steps: [
          { role: "developer", model: lightModel },
          { role: "tests", model: null },
          { role: "reviewer", model: lightModel },
        ],
      })
      const autoStandard = await readDecision(await preview(url, standard))
      expect(autoStandard).toMatchObject({
        kind: "planned",
        steps: [
          { role: "decision", model: strongModel },
          { role: "developer", model: lightModel },
          { role: "tests", model: null },
          { role: "reviewer", model: lightModel },
        ],
      })
      const manual = await readDecision(
        await preview(url, {
          task: privateTask,
          selection: { mode: "manual", model: strongModel, reasoning: "medium" },
        }),
      )
      expect(manual.kind).toBe("planned")
      if (manual.kind !== "planned") throw new Error("Expected a Manual route with model steps")
      const modelSteps = manual.steps.filter((step) => step.model !== null)
      expect(modelSteps.length).toBeGreaterThan(0)
      for (const step of modelSteps) expect(step).toMatchObject({ model: strongModel, reasoning: "medium" })
      expect(
        await readDecision(
          await preview(url, {
            task: privateTask,
            selection: { mode: "manual", model: lightModel, reasoning: "high" },
          }),
        ),
      ).toMatchObject({ kind: "blocked", reason: "reasoning-unsupported" })

      await writeFile(profilePath, JSON.stringify(profile("fixture-v2", false)))
      expect((await readCatalog(url)).profileVersion).toBe(first.version)
      expect(await readDecision(await preview(url, low))).toEqual(autoLow)
      expect(await readDecision(await preview(url, standard))).toEqual(autoStandard)
    })
    await withServer(root, profilePath, async (url) => {
      expect((await readCatalog(url)).profileVersion).toBe("fixture-v2")
      expect(await readDecision(await preview(url, low))).toMatchObject({
        kind: "planned",
        profileVersion: "fixture-v2",
      })
      expect(await readDecision(await preview(url, standard))).toMatchObject({
        kind: "blocked",
        reason: "model-unavailable",
        role: "decision",
      })
    })
  } finally {
    await rm(root, { force: true, recursive: true, maxRetries: 3 })
  }
})

test("keeps local greetings available while missing or malformed profiles block model work", async () => {
  const root = await mkdtemp(join(tmpdir(), "efp-routing-http-"))
  const profilePath = join(root, privateProfileFile)
  try {
    await writeFile(profilePath, '{"private":"' + malformedProfileMarker + '"')
    for (const fixture of [
      { status: "unconfigured", path: undefined },
      { status: "invalid", path: profilePath },
    ] as const) {
      await withServer(root, fixture.path, async (url) => {
        expect(await readCatalog(url)).toEqual({ status: fixture.status, profileVersion: null, models: [] })
        expect(await readDecision(await preview(url, { ...low, task: "Привет!" }))).toMatchObject({
          kind: "local-reply",
          message: expect.any(String),
        })
        expect(await readDecision(await preview(url, low))).toMatchObject({
          kind: "blocked",
          reason: "profile-unavailable",
        })
      })
    }
  } finally {
    await rm(root, { force: true, recursive: true, maxRetries: 3 })
  }
})

test("rejects foreign clients and unknown HTTP input fields with safe errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "efp-routing-http-"))
  try {
    await withServer(root, undefined, async (url) => {
      const denied = await fetch(new URL(catalogPath, url))
      expect(denied.status).toBe(403)
      expect(denied.headers.get("cache-control")).toBe("no-store")
      expect(await denied.json()).toEqual({ code: "invalid-origin" })

      const forbiddenHeaders: Record<string, string>[] = [
        { ...commandHeaders, origin: "http://127.0.0.1:4177" },
        { ...clientHeaders, "content-type": "application/json" },
        { origin, "content-type": "application/json" },
        { ...commandHeaders, "sec-fetch-site": "cross-site" },
      ]
      for (const headers of forbiddenHeaders) {
        const response = await preview(url, low, headers)
        expect(response.status).toBe(403)
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(await response.json()).toEqual({ code: "invalid-origin" })
      }

      for (const invalid of [
        { ...low, profilePath: privateProfileFile },
        { ...low, selection: { ...low.selection, trusted: true } },
        { task: "", selection: low.selection },
      ]) {
        const response = await preview(url, invalid)
        expect(response.status).toBe(400)
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(await response.json()).toEqual({ code: "invalid-input" })
      }
    })
  } finally {
    await rm(root, { force: true, recursive: true, maxRetries: 3 })
  }
})
