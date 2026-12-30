import { localEngine, projectName } from "./engine.mjs"
import { checkout, root, target } from "./target.mjs"

// Only the read-only preview is run inside Docker. The caller passes neither a diff nor GitHub credentials.
const [project, runId, ...rest] = process.argv.slice(2)
try {
  if (!project || !projectName.test(project) || !runId || !/^[0-9a-z-]{1,80}$/i.test(runId) || rest.length)
    throw new Error()
  const { docker } = localEngine(root)
  const sha = checkout()
  const pinned = target(docker, "workflow", project, { preview: true })
  if (docker("exec", pinned.id, "/usr/bin/cat", "/opt/efp/.revision") !== sha) throw new Error()
  const evidence = docker(
    "exec",
    pinned.id,
    "/usr/local/bin/bun",
    "--no-env-file",
    "--no-install",
    "packages/core/script/efp/workflow-pr.ts",
    runId,
    "--container-evidence",
  )
  if (
    JSON.stringify(target(docker, "workflow", project, { preview: true })) !== JSON.stringify(pinned) ||
    checkout() !== sha ||
    evidence.length > 1024 ||
    !/^\[[\x20-\x7e]+\]$/.test(evidence)
  )
    throw new Error()
  console.log(evidence)
} catch {
  console.error("Expected the matching local Workflow image, a configured GitHub repository and an accepted task.")
  process.exitCode = 1
}
