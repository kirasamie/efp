import {
  agentProfileKey, validAgentProfileName, type ProviderAgentLibrary, type ProviderAgentRequest, type ProviderFailure,
} from "@opencode/schema/efp-desktop-provider"
import { Effect } from "effect"
import type { AgentProfileStore, Library, SavedAgentProfile } from "./agent-profile-store"
import { checkRoles, effectiveRoles, recommend, type Facts } from "./agent-selection"

function summary(library: Library, issue?: ProviderAgentLibrary["issue"]): ProviderAgentLibrary {
  const items = library.items.map(({ name, effort }) => ({ name, effort }))
  return { version: library.version, items, ...(issue && { issue }) }
}

/** Listing and removing never require a catalog. All other operations use local snapshots only. */
export const agentProfiles = Effect.fnUntraced(function* (
  store: AgentProfileStore,
  input: ProviderAgentRequest,
  facts: Effect.Effect<Facts, ProviderFailure>,
) {
  const library = yield* store.read
  if (input.action === "list") return summary(library)
  if (input.action === "recommend") return { ...summary(library), ...recommend(yield* facts, input) }
  if (input.version !== library.version) return summary(library, "changed")
  if (!validAgentProfileName(input.name)) return summary(library, "name")
  const found = library.items.find(item => agentProfileKey(item.name) === agentProfileKey(input.name))
  if (input.action === "load") {
    if (!found || found.name !== input.name) return summary(library, "changed")
    return { ...summary(library), ...checkRoles(yield* facts, found, found) }
  }
  let items: readonly SavedAgentProfile[]
  if (input.action === "save") {
    if (found) return summary(library, "name")
    if (library.items.length >= 8) return summary(library, "full")
    const source = yield* facts
    const roles = effectiveRoles(source.directory, input.routing, input.effort)
    if (!roles) return summary(library, "no-match")
    const checked = checkRoles(source, input, roles)
    if (!checked.proposal) return summary(library, checked.issue)
    items = [...library.items, { name: input.name, effort: input.effort, rules: input.rules, ...roles }]
  } else {
    if (!found || found.name !== input.name) return summary(library, "changed")
    items = library.items.filter(item => item !== found)
  }
  const written = yield* store.write(library.version, items)
  return written ? summary(written) : summary(yield* store.read, "changed")
})
