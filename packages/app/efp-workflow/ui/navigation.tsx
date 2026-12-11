import { createContext, createSignal, onCleanup, splitProps, useContext, type JSX, type ParentProps } from "solid-js"
import { resolveView } from "./route"

/** Reads the run and view addressed by the current URL. */
function readRoute() {
  const query = new URLSearchParams(location.search)

  return { runId: query.get("run"), retryOf: query.get("retry"), view: resolveView(query.get("view"), location.hash) }
}

const Navigation = createContext<{
  route: () => ReturnType<typeof readRoute>
  navigate: (href: string) => void
  replace: (href: string) => void
}>()

/** Keeps internal links in the current document and mirrors browser back and forward. */
export function WorkflowNavigation(props: ParentProps) {
  const [route, setRoute] = createSignal(readRoute())
  const sync = () => setRoute(readRoute())

  window.addEventListener("popstate", sync)
  onCleanup(() => window.removeEventListener("popstate", sync))

  return (
    <Navigation.Provider
      value={{
        route,
        navigate: (href) => {
          if (location.search === href && !location.hash) return
          history.pushState(null, "", href)
          sync()
          window.scrollTo({ top: 0, behavior: "auto" })
          document.getElementById("workflow-content")?.focus({ preventScroll: true })
        },
        replace: (href) => {
          history.replaceState(null, "", href)
          sync()
        },
      }}
    >
      {props.children}
    </Navigation.Provider>
  )
}

/** Returns the navigation shared by the shell and the run links. */
export function useWorkflowNavigation() {
  const navigation = useContext(Navigation)

  if (!navigation) throw new Error("Workflow navigation provider is missing")

  return navigation
}

/** Navigates in place for a standard click and keeps native link behavior for modified clicks. */
export function WorkflowLink(props: Omit<JSX.AnchorHTMLAttributes<HTMLAnchorElement>, "onClick"> & { href: string }) {
  const navigation = useWorkflowNavigation()
  const [local, rest] = splitProps(props, ["href"])

  return (
    <a
      {...rest}
      href={local.href}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.altKey
        )
          return
        event.preventDefault()
        navigation.navigate(local.href)
      }}
    />
  )
}
