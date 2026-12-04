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

test("reserves a lone model for its strongest verified Effort", () => {
  expect(selectVerifiedEfforts([
    { id: "same", deepest: "standard" },
  ])).toEqual({
    autoModels: { standard: "same" },
    autoWorkerModels: {},
    modelIds: ["same"],
  })
})

test("uses a cheaper eligible model once and leaves unverified levels empty", () => {
  expect(selectVerifiedEfforts([
    { id: "lower-cost", deepest: "high", estimatedPrice: 1 },
    { id: "higher-cost", deepest: "high", estimatedPrice: 2 },
    { id: "lower-cost", deepest: "low", estimatedPrice: 1 },
  ])).toEqual({
    autoModels: { standard: "lower-cost", high: "higher-cost" },
    autoWorkerModels: { high: "lower-cost" },
    modelIds: ["lower-cost", "higher-cost"],
  })
})
