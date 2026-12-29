import { Schema } from "effect"
import { oauthClients } from "./oauth-identity"
import { localOrigin, OwnerRegistration } from "./oauth-store"
import { OperatorProfile, operatorChat } from "./operator-profile"

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      github: Schema.optionalKey(OwnerRegistration),
      google: Schema.optionalKey(OwnerRegistration),
      chat: Schema.optionalKey(OperatorProfile),
    }),
  ),
  { onExcessProperty: "error" },
)

/** Only the operator-approved origin selects the callback. A credentials document cannot redirect it. */
export function readWebAccess(input: string, origin = localOrigin) {
  const {chat: profile, ...saved} = decode(input)
  const entries = Object.values(saved)
  const clients = entries.map(({client}) => client)
  const secrets = entries.map(({secret}) => secret)
  const chat = profile && operatorChat(profile)
  if (profile?.key && secrets.includes(profile.key)) throw new Error("Separate credentials are required.")
  if (profile?.key) secrets.push(profile.key)
  const published = JSON.stringify([origin, clients, chat?.endpoint, chat?.selection, chat?.budget])
  if (
    (!entries.length && (!chat || origin !== localOrigin)) ||
    secrets.some(secret => secret.length < 8 || published.includes(secret))
  )
    throw new Error("Invalid Web registration.")
  return { providers: oauthClients(new URL(origin), saved, {}), chat }
}
