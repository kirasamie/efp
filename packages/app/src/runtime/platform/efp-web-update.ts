import { Option, Schema } from "effect"

const Candidate = Schema.Struct({ revision: Schema.String, protocol: Schema.Int })

const decodeCandidate = Schema.decodeUnknownOption(Candidate)

function isValidRevision(revision: string): boolean {
  return /^[a-f0-9]{40}$/.test(revision)
}

/**
 * Returns update state for EFP web based on revision and protocol.
 * "invalid" unless Option.isSome and all revisions are lowercase 40-hex,
 * "incompatible" if protocol !== 1, "current" if same revision,
 * otherwise "blocked" if dirty, busy, writing or disconnected, else "ready".
 */
export function webUpdateState(
  current: string,
  candidate: typeof Candidate.Type | null | undefined,
  activity: { dirty: boolean; busy: boolean; writing: boolean; connected: boolean }
): "invalid" | "current" | "incompatible" | "blocked" | "ready" {
  if (!isValidRevision(current)) return "invalid"
  const decoded = decodeCandidate(candidate)

  if (!Option.isSome(decoded)) return "invalid"
  const { revision, protocol } = decoded.value

  if (!isValidRevision(revision)) return "invalid"

  if (protocol !== 1) return "incompatible"

  if (revision === current) return "current"

  if (activity.dirty || activity.busy || activity.writing || !activity.connected) return "blocked"

  return "ready"
}
