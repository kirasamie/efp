import { Option, Schema } from "effect"
import { basename, isAbsolute, normalize } from "node:path"

const Token = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024), Schema.isPattern(/^[^\0\r\n]+$/))
const OperatorCommand = Schema.Struct({
  label: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80), Schema.isPattern(/^[^\x00-\x1f\x7f]+$/)),
  command: Token,
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(2048), Schema.isPattern(/^[^\0]*$/)))
    .check(Schema.isMaxLength(24)),
})
const CommandList = Schema.fromJsonString(Schema.Array(OperatorCommand).check(Schema.isMinLength(1), Schema.isMaxLength(4)))
const decode = Schema.decodeUnknownOption(CommandList, { onExcessProperty: "error" })

/** One command resolved by the service operator; labels are the only command metadata sent to the browser. */
export type CodeVerificationCommand = typeof OperatorCommand.Type

/** Distinguishes a missing operator command list from an invalid configuration. */
export type CodeVerificationConfig =
  | { readonly state: "unconfigured" | "invalid" }
  | { readonly state: "configured"; readonly commands: readonly CodeVerificationCommand[] }

/** Parses the developer-owned configuration and resolves direct, shell-free executables. */
export function readCodeVerificationConfig(value: string | undefined): CodeVerificationConfig {
  if (value === undefined) return { state: "unconfigured" }
  if (value.length > 32_768) return { state: "invalid" }

  const parsed = Option.getOrUndefined(decode(value))
  if (!parsed) return { state: "invalid" }

  const commands: CodeVerificationCommand[] = []
  for (const candidate of parsed) {
    let command = candidate.command
    if (command === "bun" || command === "node") {
      const binary = command === "bun" ? process.execPath : Bun.which("node")
      if (!binary) return { state: "invalid" }
      command = binary
    }

    if (!isAbsolute(command) || /\.(?:cmd|bat)$/i.test(command)) return { state: "invalid" }
    if (commands.some(({ label }) => label === candidate.label)) return { state: "invalid" }
    const bun = /^(?:bun|bun-debug)(?:\.exe)?$/i.test(basename(command)) ||
      normalize(command).toLowerCase() === normalize(process.execPath).toLowerCase()
    const args = bun ? ["--no-env-file", "--no-install", ...candidate.args] : candidate.args
    commands.push({ ...candidate, command, args })
  }
  return { state: "configured", commands }
}
