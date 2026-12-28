const workflowSettings = new Set([
  "EFP_WORKFLOW_DB",
  "EFP_WORKFLOW_DESKTOP_RELEASES",
  "EFP_WORKFLOW_GITHUB_REPO",
  "EFP_WORKFLOW_OPENCODE_PASSWORD",
  "EFP_WORKFLOW_OPENCODE_PORT",
  "EFP_WORKFLOW_PORT",
  "EFP_WORKFLOW_REPO",
  "EFP_WORKFLOW_TEST_COMMANDS_JSON",
  "EFP_WORKFLOW_WEB_ORIGIN",
  "EFP_LANGFUSE_BASE_URL",
  "EFP_LANGFUSE_PUBLIC_KEY",
  "EFP_LANGFUSE_SECRET_KEY",
  "EFP_LANGFUSE_ENVIRONMENT",
  "EFP_RESEARCH_FIXTURE",
  "EFP_RESEARCH_LIVE",
  "EFP_REVISION",
  "EFP_ROUTING_PROFILE_PATH",
])

// The coordinator and the two role overrides use the same provider fields.
const providerSetting =
  /^(?:EFP_(?:DEVELOPER|REVIEWER)_)?AI_(?:API_(?:PROVIDER|BASE_URL|KEY|CURRENCY|REASONING_FORMAT|RESPONSE_FORMAT)|MODEL_ID)$/

/**
 * Remove server settings from a child environment or the dedicated EFP main process.
 * The launcher resolves the demo directory before crossing this boundary.
 * @param {Record<string, string | undefined>} env
 */
export function clearWorkflowEnvironment(env) {
  for (const name of Object.keys(env)) {
    const key = name.toUpperCase()
    if (workflowSettings.has(key) || providerSetting.test(key)) delete env[name]
  }
}
