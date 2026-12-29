import { get } from "node:http"

// Check only the internal listener, never the public DNS entry or the OAuth providers.
process.exitCode = 1
const origin = URL.parse(process.env.EFP_WEB_HTTPS_ORIGIN)
if (origin?.protocol !== "https:" || origin.origin !== process.env.EFP_WEB_HTTPS_ORIGIN) process.exit(1)
const req = get(
  {
    hostname: "127.0.0.1",
    port: 4319,
    path: "/efp/login",
    headers: { host: origin.host, "x-forwarded-proto": "https" },
    signal: AbortSignal.timeout(3500),
    agent: false,
  },
  (response) => {
    if (response.statusCode !== 200) process.exit(1)
    let result = ""
    response.setEncoding("utf8")
    response.on("data", (chunk) => {
      result += chunk
      if (result.length > 512) process.exit(1)
    })
    response.on("end", () => {
      try {
        const { pairing, providers } = JSON.parse(result)
        if (pairing === false && Array.isArray(providers) && providers.length > 0) process.exitCode = 0
      } catch {
        // The health check stays failed for incomplete responses.
      }
    })
    response.on("error", () => process.exit(1))
  },
)
req.on("error", () => process.exit(1))
