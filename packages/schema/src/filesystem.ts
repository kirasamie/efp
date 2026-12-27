export * as FileSystem from "./filesystem.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { ephemeral, inventory } from "./event.js"
import { AbsolutePath, NonNegativeInt, PositiveInt, RelativePath } from "./schema.js"

const Changed = ephemeral({
  type: "filesystem.changed",
  schema: {
    file: Schema.String,
    event: Schema.Literals(["add", "change", "unlink"]),
  },
})
export const Event = { Changed, Definitions: inventory(Changed) }

export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export const Entry = Schema.Struct({
  path: RelativePath,
  type: Schema.Literals(["file", "directory"]),
}).annotate({ identifier: "FileSystem.Entry" })

export interface Submatch extends Schema.Schema.Type<typeof Submatch> {}
export const Submatch = Schema.Struct({
  text: Schema.String,
  start: NonNegativeInt,
  end: NonNegativeInt,
}).annotate({ identifier: "FileSystem.Submatch" })

export interface Match extends Schema.Schema.Type<typeof Match> {}
export const Match = Schema.Struct({
  entry: Entry,
  line: PositiveInt,
  offset: NonNegativeInt,
  text: Schema.String,
  submatches: Schema.Array(Submatch),
}).annotate({ identifier: "FileSystem.Match" })

export class FindInput extends Schema.Class<FindInput>("FileSystem.FindInput")({
  query: Schema.String,
  type: Schema.Literals(["file", "directory"]).pipe(optional),
  limit: PositiveInt.pipe(optional),
}) {}

export interface Write extends Schema.Schema.Type<typeof Write> {}
export const Write = Schema.Struct({
  path: AbsolutePath,
}).annotate({ identifier: "FileSystem.Write" })

/** A single empty entry in an existing local directory, without overwriting existing names. */
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}
export const CreateInput = Schema.Struct({
  kind: Schema.Literals(["file", "directory"]),
}).annotate({ identifier: "FileSystem.CreateInput" })

/** A name collision is a normal outcome, regardless of the existing entry's kind. */
export interface Create extends Schema.Schema.Type<typeof Create> {}
export const Create = Schema.Struct({
  status: Schema.Literals(["created", "exists"]),
}).annotate({ identifier: "FileSystem.Create" })

/** The digest covers all original bytes, including any UTF-8 BOM and line endings. */
export interface UpdateInput extends Schema.Schema.Type<typeof UpdateInput> {}
export const UpdateInput = Schema.Struct({
  expectedSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  content: Schema.String,
}).annotate({ identifier: "FileSystem.UpdateInput" })

/** Conflicts include the exact checked text when the server supports returning it. */
export interface Update extends Schema.Schema.Type<typeof Update> {}
export const Update = Schema.Struct({
  status: Schema.Literals(["saved", "conflict"]),
  content: Schema.String.pipe(optional),
}).annotate({ identifier: "FileSystem.Update" })
