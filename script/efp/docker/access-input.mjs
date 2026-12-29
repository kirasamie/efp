import { request } from "node:http"

// This helper runs only inside the pinned container. An abstract socket is local to its Linux network namespace.
const [service, boot, ...rest] = process.argv.slice(2)
async function submit() {
  if (
    process.platform !== "linux" ||
    !["web", "workflow"].includes(service) ||
    rest.length ||
    (boot !== undefined && !/^[a-f0-9-]{36}$/.test(boot))
  )
    throw new Error()
  const buffers = []
  let length = 0
  if (boot) {
    for await (const chunk of process.stdin) {
      length += chunk.length
      if (length > 32768) throw new Error()
      buffers.push(chunk)
    }
    if (!length) throw new Error()
  }
  // socketPath precludes a TCP fallback, proxies and automatic redirects.
  const response = await new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: "\0efp-access-" + service,
        path: boot ? "/input/" + boot : "/ready",
        method: boot ? "POST" : "GET",
        headers: { "content-type": "application/json", "content-length": length },
        agent: false,
        signal: AbortSignal.timeout(6000),
      },
      resolve,
    )
    req.on("error", reject)
    req.end(Buffer.concat(buffers))
  })
  if (boot) {
    response.resume()
    if (response.statusCode === 422) return "invalid"
    if (response.statusCode !== 204) throw new Error()
    return "accepted"
  }
  if (response.statusCode !== 200) throw new Error()
  let text = ""
  for await (const chunk of response) {
    text += chunk
    if (text.length > 512) throw new Error()
  }
  const reply = JSON.parse(text)
  if (
    reply.service !== service ||
    reply.origin !== process.env.EFP_WEB_HTTPS_ORIGIN ||
    !/^[a-f0-9]{40}$/.test(reply.revision) ||
    !/^[a-f0-9-]{36}$/.test(reply.boot)
  )
    throw new Error()
  return [reply.revision, reply.boot, ...(reply.origin ? [reply.origin] : [])].join(" ")
}

try {
  console.log(await submit())
} catch {
  process.exitCode = 1
}
