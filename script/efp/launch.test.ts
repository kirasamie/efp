import { expect, test } from "bun:test"
import { providerConfig } from "./launch"

const env = {
  AI_API_PROVIDER: "Custom API",
  AI_API_BASE_URL: "https://api.example.test/v1/",
  AI_API_KEY: "private-test-value",
  AI_MODEL_ID: " sample/model ",
}

test("offline preview and complete provider configuration", () => {
  expect(providerConfig({})).toBeUndefined()
  const config = providerConfig(env)
  expect(config?.providers.efp.settings.baseURL).toBe("https://api.example.test/v1")
  expect(config?.providers.efp.models.selected.modelID).toBe("sample/model")
  expect(JSON.stringify(config)).not.toContain("private-test-value")
})
test("partial or unsafe endpoint cannot receive credentials", () => {
  expect(() => providerConfig({ AI_API_KEY: "test" })).toThrow()
  expect(() => providerConfig({ ...env, AI_API_BASE_URL: undefined })).toThrow()
  expect(() => providerConfig({ ...env, AI_API_BASE_URL: "http://api.example.test/v1" })).toThrow()
  expect(() => providerConfig({ ...env, AI_API_BASE_URL: "https://name:password@api.example.test/v1" })).toThrow()
})
