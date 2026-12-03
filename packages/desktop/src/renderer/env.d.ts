import type { ElectronNative } from "../preload/types"

declare global {
  interface ImportMetaEnv {
    readonly OPENCODE_TEST_ONBOARDING: boolean
    readonly OPENCODE_EFP_DESKTOP: boolean
  }

  interface Window {
    electron: ElectronNative
  }
}
