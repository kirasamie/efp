/**
 * Returns url.origin for a canonical HTTPS origin, or HTTP loopback origin (127.0.0.1, localhost, [::1]),
 * optionally with a single trailing slash. Rejects input with credentials, path, query, hash, backslash, whitespace, or alternate encodings.
 * HTTPS: Accept any valid host and no explicit port. HTTP: Accept only 127.0.0.1, localhost, [::1], disallow port 0. Returns url.origin or undefined.
 */
export function webOrigin(value: string): string | undefined {
  if (!value || typeof value !== "string") return undefined
  if (/\s/.test(value) || value.includes("\\")) return undefined

  const input = value.endsWith("/") ? value.slice(0, -1) : value

  let url: URL
  try {
    url = new URL(input)
  } catch {
    return undefined
  }

  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return undefined

  if (!(url.protocol === "http:" || url.protocol === "https:")) return undefined

  const host = url.hostname

  if (url.protocol === "https:") {
    if (url.port && Number(url.port) === 0) return undefined
    // Any valid host, no explicit port required
  } else {
    // HTTP: Only allow loopback, port not required, but if present must be nonzero
    if (!(host === "127.0.0.1" || host === "localhost" || host === "[::1]")) return undefined
    if (url.port && Number(url.port) === 0) return undefined
  }

  // Must match exactly url.origin or url.origin + '/'
  if (!(value === url.origin || value === url.origin + "/")) return undefined

  return url.origin
}
