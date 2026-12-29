import { Schema } from "effect"

/** The local Desktop client never accepts a destination from a renderer or a project. */
export const efpLocalWebOrigin = "http://127.0.0.1:4319"

/** Public gateway capabilities. This message does not grant access to a workspace. */
export const EfpWebLogin = Schema.Struct({
  providers: Schema.Array(Schema.Literals(["github", "google"])),
  pairing: Schema.Boolean,
})
