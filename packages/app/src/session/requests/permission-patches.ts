import type { PermissionRequest } from "@opencode/client/promise"
import { Option, Schema } from "effect"

const decodeFiles = Schema.decodeUnknownOption(
  Schema.NonEmptyArray(Schema.Struct({ patch: Schema.String.check(Schema.isMinLength(1)) })),
)

const decodeDiff = Schema.decodeUnknownOption(Schema.String.check(Schema.isMinLength(1)))

/** Prefer complete per-file patches for edit approvals, falling back to the combined diff. */
export function permissionPatches(request: Pick<PermissionRequest, "action" | "metadata">): readonly string[] {
  if (request.action !== "edit") return []
  const files = decodeFiles(request.metadata?.files)

  if (Option.isSome(files)) return files.value.map((file) => file.patch)

  return Option.toArray(decodeDiff(request.metadata?.diff))
}
