import path from "node:path"

export type Channel = "local" | "dev" | "beta" | "prod"

export const EFP_APP_NAME = "EFP"
export const EFP_APP_ID = "local.efp.desktop"

const appNames: Record<Channel, string> = {
  local: "OpenCode Dev",
  dev: "OpenCode Dev",
  beta: "OpenCode Beta",
  prod: "OpenCode",
}

const appIDs: Record<Channel, string> = {
  local: "ai.opencode.desktop.dev",
  dev: "ai.opencode.desktop.dev",
  beta: "ai.opencode.desktop.beta",
  prod: "ai.opencode.desktop",
}

// Unpackaged dev runs keep the dev profile directory (`appID`), but use a separate Windows
// AppUserModelID: Electron writes a Start Menu `Electron.lnk` with the active AUMID on the first
// toast, which would otherwise shadow the installed OpenCode Dev shortcut and route its toast
// clicks to bare `electron.exe`.
const LOCAL_APP_USER_MODEL_ID = "ai.opencode.desktop.local"

/** Resolves the channel identity with a distinct Windows AUMID for source launches. */
export function resolveIdentity(channel: Channel, packaged: boolean, efp = false) {
  if (efp) {
    return {
      appName: EFP_APP_NAME,
      appID: EFP_APP_ID,
      appUserModelID: packaged ? EFP_APP_ID : "local.efp.desktop.dev",
    }
  }

  return {
    appName: packaged ? appNames[channel] : "OpenCode Dev",
    appID: packaged ? appIDs[channel] : "ai.opencode.desktop.dev",
    appUserModelID: packaged ? appIDs[channel] : LOCAL_APP_USER_MODEL_ID,
  }
}

export function isCollidingDevShortcut(
  shortcut: { readonly appUserModelId?: string; readonly target: string },
  appUserModelID: string,
  execPath: string,
) {
  if (!shortcut.appUserModelId) return false

  if (shortcut.appUserModelId.toLowerCase() !== appUserModelID.toLowerCase()) return false

  return path.win32.normalize(shortcut.target).toLowerCase() !== path.win32.normalize(execPath).toLowerCase()
}
