import { EfpMediaReceipt } from "@opencode/util/efp-media-receipt"
import { Option, Schema } from "effect"

export const EFP_PROJECT_IMAGE = "efp_project_image"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(EfpMediaReceipt), { onExcessProperty: "error" })

/** Only a complete, bounded receipt can supply a project path. Old or malformed results keep the generic row. */
export function savedMedia(status?: string, output?: string) {
  if (status !== "completed" || !output || output.length > 4096) return

  return Option.getOrUndefined(decode(output))
}
