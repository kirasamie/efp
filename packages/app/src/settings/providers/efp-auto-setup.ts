import type { ProviderProfile } from "@opencode/schema/efp-desktop-provider"
import { efpDesktopEfforts } from "@opencode/schema/efp-desktop-runtime"

/** Attempts at most two batches and reports each saved revision before starting the next one. */
export async function initializeAutoSettings(input: {
  readonly initial: ProviderProfile
  readonly signal: AbortSignal
  readonly calibrate: (revision: string, mode: true | "continue") => Promise<ProviderProfile>
  readonly onSaved: (profile: ProviderProfile) => void
  readonly isEmptyBatch: (cause: unknown) => boolean
}) {
  let current = input.initial

  for (let batch = 0; batch < 2 && !input.signal.aborted; batch++) {
    try {
      current = await input.calibrate(current.revision, batch === 0 ? true : "continue")
    } catch (error) {
      if (batch !== 0 || !input.isEmptyBatch(error)) throw error
      continue
    }

    input.onSaved(current)

    if (efpDesktopEfforts.every((effort) => current.autoModels?.[effort])) return
  }
}
