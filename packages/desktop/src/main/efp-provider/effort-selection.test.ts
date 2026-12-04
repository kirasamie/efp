import { expect, test } from "bun:test"
import { selectVerifiedEfforts } from "./effort-selection"

test("keeps price and verified capabilities independent for each Effort", () => {
  expect(selectVerifiedEfforts([
    { id: "vendor/deep", deepest: "high", estimatedPrice: 3 },
    { id: "vendor/basic", deepest: "low", estimatedPrice: 1 },
    { id: "vendor/middle", deepest: "standard", estimatedPrice: 2 },
  ])).toEqual({
    autoModels: { low: "vendor/basic", standard: "vendor/middle", high: "vendor/deep" },
    autoWorkerModels: { standard: "vendor/basic", high: "vendor/middle" },
    modelIds: ["vendor/basic", "vendor/middle", "vendor/deep"],
  })
})

test("does not inflate a result or require different models for verified Efforts", () => {
  expect(selectVerifiedEfforts([
    { id: "same", deepest: "standard" },
  ])).toEqual({
    autoModels: { low: "same", standard: "same" },
    autoWorkerModels: {},
    modelIds: ["same"],
  })
})
