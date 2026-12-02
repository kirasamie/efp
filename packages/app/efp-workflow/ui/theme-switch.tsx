import { useTheme } from "@opencode/ui/theme/context"
import { onMount } from "solid-js"
import "./theme-switch.css"

/** Toggles the persisted OpenCode color scheme between light and dark. */
export function ThemeSwitch() {
  const theme = useTheme()
  const dark = () => theme.mode() === "dark"

  onMount(() => {
    if (theme.colorScheme() === "system") theme.setColorScheme(theme.mode())
  })

  return (
    <button
      class="theme-toggle"
      type="button"
      role="switch"
      aria-label="Тёмная тема"
      aria-checked={dark()}
      title={dark() ? "Включить светлую тему" : "Включить тёмную тему"}
      onClick={() => theme.setColorScheme(dark() ? "light" : "dark")}
    >
      <span class="theme-thumb" aria-hidden="true"></span>
      <span class="theme-symbol sun" aria-hidden="true">
        ☼
      </span>
      <span class="theme-symbol moon" aria-hidden="true">
        ☾
      </span>
    </button>
  )
}
