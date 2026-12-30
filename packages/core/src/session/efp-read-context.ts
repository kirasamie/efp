import { ToolMessage, type LLMRequest, type ToolResultPart } from "@opencode/ai/effect"

/** Only complete numbered text reads can serve as references. Reject partial pages and extra annotations. */
export function snapshot(text: string) {
  const [header, ...lines] = text.split("\n")
  const match = /^Read file .+, lines 1-(\d+)$/.exec(header)
  if (!match || Number(match[1]) !== lines.length) return
  if (!lines.every((line, index) => line.startsWith(String(index + 1) + ": "))) return
  return { header, lines }
}

/**
 * Keep the first full read of a range in the prefix. For later reads, include every line that differs from that
 * same original, never a chain of deltas. Only this outbound request changes, not stored results or tool call IDs.
 */
export function compactRepeatedReads(messages: LLMRequest["messages"]) {
  const anchors = new Map<string, string[]>()
  function compact(part: ToolResultPart) {
    if (part.name !== "read" || part.namespace || part.providerExecuted || part.result.type !== "text") return part
    const text = part.result.value
    if (typeof text !== "string") return part
    const page = snapshot(text)
    if (!page) return part
    const first = anchors.get(page.header)
    if (!first) {
      anchors.set(page.header, page.lines)
      return part
    }
    // A small original is still the first full read if the file later grows.
    if (text.length < 1024) return part
    const changed = page.lines.filter((line, index) => line !== first[index])
    const value = [
      page.header,
      changed.length
        ? "Same as the first full read of this range above, except for these current numbered lines:"
        : "Identical to the first full read of this range above.",
      ...changed,
    ].join("\n")
    if (value.length > text.length / 2) return part
    return { ...part, result: { ...part.result, value } }
  }

  return messages.map((message) => {
    if (message.role === "assistant" && message.content.some((part) => part.type === "compaction")) anchors.clear()
    if (message.role !== "tool") return message
    const content = message.content.map(compact)
    return content.every((part, index) => part === message.content[index])
      ? message
      : new ToolMessage({ ...message, content })
  })
}
