import { expect, test } from "bun:test"
import { providerConfig } from "./launch"

test("offline preview and complete provider configuration", () => {
  expect(providerConfig({})).toBeUndefined()
  const config = providerConfig({ AI_API_PROVIDER: "polza", AI_API_KEY: "private-test-value", AI_MODEL_ID: " sample/model " })
  expect(config?.providers.efp.models.selected.modelID).toBe("sample/model")
  expect(JSON.stringify(config)).not.toContain("private-test-value")
})
test("partial or unknown provider cannot receive credentials", () => {
  expect(() => providerConfig({ AI_API_KEY: "test" })).toThrow()
  expect(() => providerConfig({ AI_API_PROVIDER: "unknown", AI_API_KEY: "test", AI_MODEL_ID: "sample" })).toThrow()
})
