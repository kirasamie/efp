const maxCompletionBytes = 8 * 1024 * 1024
const maxTrackedFields = 4096
const maxDepth = 64
const maxTrackedCharacters = 2 * 1024 * 1024

/**
 * Validates a bounded response before emitting bytes so a credential split across semantic SSE
 * deltas never leaks a prefix. Both JSON and SSE retain their original wire content on success.
 */
export function protectCompletionResponse(response: Response, secret: string | undefined): Response {
  if (!response.ok || !response.body) return response
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
  if (type !== "text/event-stream" && type !== "application/json") return response

  const decoder = new TextDecoder("utf-8", { fatal: true })
  const chunks: Uint8Array[] = []
  let length = 0

  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk) {
        length += chunk.byteLength
        if (length > maxCompletionBytes) throw invalidCompletion()
        chunks.push(chunk)
      },
      flush(controller) {
        try {
          const bytes = Buffer.concat(chunks, length)
          inspectCompletion(decoder.decode(bytes), type, secret)
          controller.enqueue(bytes)
        } catch {
          throw invalidCompletion()
        }
      },
    }),
  )
  return new Response(body, { status: response.status, headers: response.headers })
}

/** Inspects decoded JSON values and matching field paths across SSE events. */
function inspectCompletion(text: string, type: string, secret: string | undefined) {
  const preceding = new Map<string, string>()
  let trackedCharacters = 0
  if (secret && text.includes(secret)) throw invalidCompletion()

  const inspect = (value: unknown, path: string, depth: number) => {
    if (depth > maxDepth) throw invalidCompletion()
    if (typeof value === "string") {
      if (!secret) return
      const joined = (preceding.get(path) ?? "") + value
      if (joined.includes(secret) || decodeEscapes(joined).includes(secret)) throw invalidCompletion()
      if (type === "text/event-stream") {
        if (preceding.size >= maxTrackedFields && !preceding.has(path)) throw invalidCompletion()
        const tail = joined.slice(1 - secret.length * 6)
        trackedCharacters += tail.length - (preceding.get(path)?.length ?? 0)
        if (trackedCharacters > maxTrackedCharacters) throw invalidCompletion()
        preceding.set(path, tail)
      }
      return
    }
    if (value === null || typeof value !== "object") return
    for (const [field, child] of Object.entries(value)) {
      if (secret && field.includes(secret)) throw invalidCompletion()
      const index =
        Array.isArray(value) && child && typeof child === "object" && "index" in child ? child.index : undefined
      const segment =
        typeof index === "number" && Number.isSafeInteger(index)
          ? "$" + index
          : field.replaceAll("~", "~0").replaceAll("/", "~1")
      inspect(child, path + "/" + segment, depth + 1)
    }
  }

  for (const data of completionFrames(text, type)) {
    if (data !== "[DONE]") inspect(JSON.parse(data), "", 0)
  }
}

/** Credential filtering and accounting must agree on every frame, including multiline SSE data. */
export function* completionFrames(text: string, type: string) {
  if (type === "application/json") {
    yield text
    return
  }
  for (const frame of text.replace(/\r\n?/g, "\n").split("\n\n")) {
    const data = frame
      .split("\n")
      .flatMap((line) => (line === "data" ? [""] : line.startsWith("data:") ? [line.slice(5).replace(/^ /, "")] : []))
      .join("\n")
    if (data) yield data
  }
}

/** Accounts for a second JSON encoding inside streamed tool arguments. */
function decodeEscapes(value: string) {
  return value.replace(
    /\\(?:u([\da-f]{4})|(["\\/]))/gi,
    (_escape, hex: string | undefined, symbol: string | undefined) =>
      hex ? String.fromCharCode(Number.parseInt(hex, 16)) : (symbol ?? ""),
  )
}

/** Produces a fixed diagnostic that never contains provider-controlled content. */
function invalidCompletion() {
  return new Error("EFP provider completion rejected")
}
