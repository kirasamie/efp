/** Keep the initial Web data location separate from the later Desktop XDG overrides. */
export interface SharedSettings {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
}

let pending: SharedSettings | undefined

/** Strip gateway-only settings before the first renderer or ordinary CLI process can inherit them. */
export function captureSharedSettings(enabled: boolean) {
  const root = process.env.EFP_SHARED_ROOT
  const env: NodeJS.ProcessEnv = {}
  delete process.env.EFP_SHARED_ROOT
  for (const [name, value] of Object.entries(process.env)) {
    if (/^EFP_(?:GOOGLE|GITHUB)_(?:CLIENT_ID|CLIENT_SECRET|OWNER_ID)$/i.test(name)) {
      env[name.toUpperCase()] = value
      delete process.env[name]
    } else if (
      /^(?:SystemRoot|WINDIR|SystemDrive|COMSPEC|TEMP|TMP|USERPROFILE|LOCALAPPDATA|XDG_DATA_HOME)$/i.test(name)
    ) {
      env[name] = value
    }
  }
  if (enabled && root) pending = { root, env }
}

/** Only the opt-in workspace process can consume the initial configuration. */
export function takeSharedSettings() {
  const settings = pending
  pending = undefined
  return settings
}
