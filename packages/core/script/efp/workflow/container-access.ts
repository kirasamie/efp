import { Schema } from "effect"
import { validateCodeConnections, validateProviderFields } from "./code-connections"
import { CodeModels } from "./code-receipt"
import { readProviderTextConfig } from "./provider-text"

/** The document cannot configure tools, subprocesses, ports or paths. All role endpoints are explicit. */
const Connection = Schema.Struct({
  provider: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)),
  baseURL: Schema.String.check(Schema.isMaxLength(2048), Schema.isPattern(/^https:\/\/[^\s\\/?#@]+(?:\/[^\s\\?#]*)?$/)),
  model: CodeModels.fields.decision,
  key: Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{8,4096}$/)),
  currency: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
  reasoningFormat: Schema.optionalKey(Schema.Literals(["none", "flat", "nested"])),
  responseFormat: Schema.optionalKey(Schema.Literals(["json_schema", "json_object"])),
})

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      decision: Connection,
      developer: Schema.optionalKey(Connection),
      reviewer: Schema.optionalKey(Connection),
    }),
  ),
  { onExcessProperty: "error" },
)

function connection(input: typeof Connection.Type) {
  const config = readProviderTextConfig({
    AI_API_PROVIDER: input.provider,
    AI_API_BASE_URL: input.baseURL,
    AI_MODEL_ID: input.model,
    AI_API_KEY: input.key,
    AI_API_CURRENCY: input.currency,
    AI_API_REASONING_FORMAT: input.reasoningFormat,
    AI_API_RESPONSE_FORMAT: input.responseFormat,
  })
  if (!config || /\/chat\/completions\/chat\/completions$/i.test(config.endpoint))
    throw new Error("Invalid Workflow connection.")
  return config
}

/** Read the complete set once, retaining only the server adapters with redacted credentials. */
export function readWorkflowAccess(body: string) {
  const data = decode(body)
  const providerConfig = connection(data.decision)
  const codeConnections =
    data.developer || data.reviewer
      ? {
          ...(data.developer && { developer: connection(data.developer) }),
          ...(data.reviewer && { reviewer: connection(data.reviewer) }),
        }
      : undefined
  if (codeConnections) validateCodeConnections(providerConfig, codeConnections)
  else validateProviderFields([providerConfig])
  return { providerConfig, codeProvider: providerConfig, codeConnections }
}
