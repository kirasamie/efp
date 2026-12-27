/**
 * Summarizes the statuses of workflow runs on the current page.
 * Returns an ordered array of present statuses and their counts.
 * The order follows the first-seen sequence in the input.
 * Does not mutate the input array.
 *
 * @param items A readonly array of objects with a 'status' property, representing workflow runs.
 * @returns Array of objects { status, count }, only statuses present, in first-seen order.
 */
import type { WorkflowRun } from "@opencode/schema/efp-workflow"

/**
 * Summarizes the statuses of workflow runs on the current page.
 * Returns an ordered array of present statuses and their counts.
 * Uses Map to preserve insertion order.
 * The order follows the first-seen sequence in the input.
 * Does not mutate the input array.
 *
 * @param items A readonly array of objects with a 'status' property, representing workflow runs.
 * @returns Array of objects { status, count }, only statuses present, in first-seen order.
 */
export function summarizeRunPage(
  items: readonly Pick<WorkflowRun, "status">[]
): Array<{ status: WorkflowRun["status"], count: number }> {
  const map = new Map<WorkflowRun["status"], number>()

  for (const item of items) {
    const st = item.status
    map.set(st, (map.get(st) ?? 0) + 1)
  }

  return Array.from(map.entries(), ([status, count]) => ({ status, count }))
}
