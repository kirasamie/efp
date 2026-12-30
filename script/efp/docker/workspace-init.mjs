import { bindWorkspace } from "./workspace.mjs"

const [action, ...extra] = process.argv.slice(2)
const service = process.env.EFP_CONTAINER_SERVICE
const adopt = action === "adopt-workspace"
try {
  if (process.platform !== "linux" || extra.length || (!adopt && action !== service)) throw new Error()
  const result = await bindWorkspace("/data", service, process.env.EFP_WORKSPACE_BIND, adopt)
  if (result === "mismatch") {
    console.error(
      "EFP workspace mismatch. Restore the original folder and mount type or use a new Compose project name.",
    )
    process.exitCode = 78
  } else if (result === "legacy") {
    console.error(
      "EFP found unbound data. Back up the stopped project, verify the original mounts and see adopt-workspace in docs/efp/COMPOSE.md.",
    )
    process.exitCode = 78
  } else if (adopt) console.log("EFP workspace confirmed for", service)
} catch {
  console.error("EFP could not verify workspace storage. Check the absolute project path and the data volume.")
  process.exitCode = 78
}
