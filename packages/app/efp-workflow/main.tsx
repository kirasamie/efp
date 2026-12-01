import { ManagedRuntime } from "effect"
import { ThemeProvider } from "@opencode/ui/theme/context"
import { Show, createResource } from "solid-js"
import { render } from "solid-js/web"
import { listRuns } from "./model/programs"
import { simulation } from "./model/simulation"
import { WorkflowPage } from "./ui/page"
import { WorkflowNavigation, useWorkflowNavigation } from "./ui/navigation"
import "./styles.css"
import "./ui/run-report.css"

const root = document.getElementById("root")

if (!root) throw new Error("Workflow preview mount is missing")

const runtime = ManagedRuntime.make(simulation)

/** Loads the demo catalog and opens the run named in the URL. */
function Preview() {
  const [initial] = createResource(() => runtime.runPromise(listRuns()).catch(() => null))
  const { route } = useWorkflowNavigation()

  return (
    <Show
      when={!initial.loading}
      fallback={
        <p class="empty" role="status">
          Загрузка workflow…
        </p>
      }
    >
      <Show
        when={initial()}
        fallback={
          <p class="empty" role="alert">
            Не удалось загрузить workflow. Обнови страницу.
          </p>
        }
      >
        {(runs) => <WorkflowPage runtime={runtime} runs={runs()} requestedRun={route().runId} view={route().view} />}
      </Show>
    </Show>
  )
}

const dispose = render(
  () => (
    <ThemeProvider>
      <WorkflowNavigation>
        <Preview />
      </WorkflowNavigation>
    </ThemeProvider>
  ),
  root,
)

if (import.meta.hot)
  import.meta.hot.dispose(() => {
    dispose()
    void runtime.dispose()
  })
