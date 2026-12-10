import { ThemeProvider } from "@opencode/ui/theme/context"
import { Toast } from "@opencode/ui/toast"
import { render } from "solid-js/web"
import { WorkflowPage } from "./ui/page"
import { WorkflowNavigation, useWorkflowNavigation } from "./ui/navigation"
import "./styles.css"
import "./ui/run-report.css"

const root = document.getElementById("root")

if (!root) throw new Error("Workflow mount is missing")

/** Opens the server-backed view addressed by the URL. */
function WorkflowApp() {
  const { route } = useWorkflowNavigation()
  return <WorkflowPage requestedRun={route().runId} view={route().view} />
}

const dispose = render(
  () => (
    <ThemeProvider>
      <WorkflowNavigation>
        <WorkflowApp />
        <Toast.Region />
      </WorkflowNavigation>
    </ThemeProvider>
  ),
  root,
)

if (import.meta.hot) import.meta.hot.dispose(dispose)
