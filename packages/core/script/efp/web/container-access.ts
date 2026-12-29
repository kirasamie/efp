import { Schema } from "effect"
import { oauthClients } from "./oauth-identity"
import { localOrigin, OwnerRegistration } from "./oauth-store"

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      github: Schema.optionalKey(OwnerRegistration),
      google: Schema.optionalKey(OwnerRegistration),
    }),
  ),
  { onExcessProperty: "error" },
)

/** Accept only explicit local registrations. Provider secrets must never occur in a public OAuth client ID. */
export function readWebAccess(input: string) {
  const saved = decode(input)
  const entries = Object.values(saved)
  if (
    entries.length === 0 ||
    entries.some(({ secret }) => secret.length < 8 || entries.some(({ client }) => client.includes(secret)))
  )
    throw new Error("Invalid Web registration.")
  return oauthClients(new URL(localOrigin), saved, {})
}
