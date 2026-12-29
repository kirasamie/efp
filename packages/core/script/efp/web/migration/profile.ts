import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

/** Use the gateway's exact canonical directory spelling, including case, for both readers. */
export function webProfile(root: string) {
  const base = process.env.XDG_DATA_HOME || process.env.LOCALAPPDATA || join(homedir(), ".local/share")
  const scope = createHash("sha256").update(root).digest("hex").slice(0, 32)
  return { scope, home: resolve(base, "EFP", "web", scope) }
}

/** Both launchers use the EFP storage channel inside their own XDG data directory. */
export function databasePath(home: string) {
  return join(home, "data", "opencode", "opencode-efp.db")
}
