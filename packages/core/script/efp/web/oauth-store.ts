import { Schema } from "effect"
import type { Registration, Service } from "./oauth-identity"

export const localOrigin = "http://127.0.0.1:4319"

/** A complete owner registration. Partial inputs are never merged with saved credentials. */
export const OwnerRegistration = Schema.Struct({
  client: Schema.String,
  secret: Schema.String,
  owner: Schema.String,
})
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(OwnerRegistration))

function key(id: Service) {
  return { service: "EFP.Local.Web.OAuth.v1." + id, name: "owner" }
}

/** Access the current Windows user's credential only for the exact local callback origin. */
export async function savedClients(origin: URL, environment: Readonly<Record<string, string | undefined>> = process.env) {
  const saved: Partial<Record<Service, Registration>> = {}
  if (process.platform !== "win32" || origin.origin !== localOrigin) return saved
  for (const id of ["github", "google"] as const) {
    const prefix = "EFP_" + id.toUpperCase()
    if (["_CLIENT_ID", "_CLIENT_SECRET", "_OWNER_ID"].some((suffix) => environment[prefix + suffix] !== undefined))
      continue
    try {
      const value = await Bun.secrets.get(key(id))
      if (value !== null) saved[id] = decode(value)
    } catch {
      throw new Error("Invalid Web OAuth storage for " + id + ". Check Windows Credential Manager.")
    }
  }
  return saved
}

/** Persist locally only after a successful enrollment and confirmation in the console. */
export async function saveOwner(id: Service, registration: Registration) {
  if (process.platform !== "win32") throw new Error("Windows required")
  const value = JSON.stringify(registration)
  await Bun.secrets.set({ ...key(id), value, persist: "local" })
  if ((await Bun.secrets.get(key(id))) !== value) throw new Error("Credential verification failed")
}

export async function forgetOwner(id: Service) {
  if (process.platform !== "win32") throw new Error("Windows required")
  await Bun.secrets.delete(key(id))
}
