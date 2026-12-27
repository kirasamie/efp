import { expect, test } from "bun:test"
import type { ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { initializeAutoSettings } from "./efp-auto-setup"

const initial: ProviderProfile = {
  kind: "custom", name: "Example", baseUrl: "https://api.example.test/v1",
  modelId: null, hasKey: true, revision: "initial", assignmentMode: "automatic",
}

const partial = { ...initial, revision: "partial", autoModels: { high: "model-high" } }

const full = {
  ...initial, revision: "full", autoModels: { low: "model-low", standard: "model-standard", high: "model-high" },
}

test.each(["empty", "partial", "complete", "cancelled"] as const)("initial Auto handles a %s batch", async (scenario) => {
  const revisions: string[] = []
  const saved: ProviderProfile[] = []
  const controller = new AbortController()

  const setup = initializeAutoSettings({
    initial,
    signal: controller.signal,
    async calibrate(revision, mode) {
      expect(mode).toBe(revisions.length === 0 ? true : "continue")
      revisions.push(revision)

      if (revisions.length === 2 && scenario === "partial") throw "rate-limited"

      if (revisions.length === 1 && scenario === "empty") throw "calibration-no-match"

      return scenario === "partial" || scenario === "cancelled" ? partial : full
    },
    onSaved(profile) {
      saved.push(profile)

      if (scenario === "cancelled") controller.abort()
    },
    isEmptyBatch: (error) => error === "calibration-no-match",
  })

  if (scenario === "partial") await expect(setup).rejects.toBe("rate-limited")
  else await setup

  expect(saved).toEqual(scenario === "partial" || scenario === "cancelled" ? [partial] : [full])

  const expected = {
    empty: ["initial", "initial"],
    partial: ["initial", "partial"],
    complete: ["initial"],
    cancelled: ["initial"],
  }

  expect(revisions).toEqual(expected[scenario])
})
