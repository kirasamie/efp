#!/usr/local/bin/node
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { request } from "node:http"

const revision = /^[a-f0-9]{40}$/
const digest = /^[a-f0-9]{64}$/
const [expected, manifest, ...extra] = process.argv.slice(2)
const valid = (value, pattern) => typeof value === "string" && pattern.test(value)
if (
  extra.length ||
  (expected && expected !== "bundled"
    ? !valid(expected, revision) || !valid(manifest, digest)
    : expected === "" || manifest !== undefined)
) {
  console.error("Usage: efp-web-status [bundled | REVISION MANIFEST_SHA256]")
  process.exit(1)
}

// This process has no browser session. Only the local control socket and the in-container HTTP listener are queried.
const signal = AbortSignal.timeout(60000)
async function get(options, limit, type, collect = true) {
  const response = await new Promise((ok, fail) => {
    const call = request({ ...options, agent: false, signal }, ok)
    call.on("error", fail)
    call.end()
  })
  if (response.statusCode !== 200 || !type.test(response.headers["content-type"] ?? "")) {
    response.destroy()
    throw new Error()
  }
  let size = 0
  const chunks = []
  for await (const chunk of response) {
    size += chunk.length
    if (size > limit) throw new Error()
    if (collect) chunks.push(chunk)
  }
  if (!size || !response.complete) throw new Error()
  return Buffer.concat(chunks)
}

async function current() {
  const data = await get(
    { socketPath: "/tmp/efp-control.sock", method: "POST", path: "/client" },
    2048,
    /^application\/json\b/,
  )
  const {
    revision: active,
    manifest,
    index,
    server,
    channel,
    selected,
    boot,
    generation,
  } = JSON.parse(data.toString("utf8"))
  if (
    !valid(boot, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/) ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    !valid(active, revision) ||
    !valid(server, revision) ||
    !valid(index, digest) ||
    !valid(manifest, digest) ||
    !["disabled", "empty", "unavailable", "unconfirmed", "ready"].includes(channel) ||
    !(selected === null || selected === "bundled" || valid(selected, revision)) ||
    server !== readFileSync("/opt/efp/.revision", "utf8").trim()
  )
    throw new Error()
  return { server, revision: active, manifest, index, channel, selected, boot, generation }
}

/** Compare the version snapshot before and after the same HTML and JavaScript requests made by a new tab. */
async function observe() {
  const first = await current()
  const address = process.env.EFP_WEB_HTTPS_ORIGIN
  const headers = address ? { host: new URL(address).host, "x-forwarded-proto": "https" } : {}
  const local = { hostname: "127.0.0.1", port: 4319, headers }
  const html = await get({ ...local, path: "/" }, 4 * 1024 * 1024, /^text\/html\b/)
  if (createHash("sha256").update(html).digest("hex") !== first.index) throw new Error()
  const path = html.toString("utf8").match(/<script\b[^>]*\bsrc="(\/[^"]+\.js)"/)?.[1]
  if (
    !path?.startsWith("/_assets/" + first.revision + "/") ||
    !/^\/[\w./-]+\.js$/.test(path) ||
    path.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error()
  await get({ ...local, path }, 128 * 1024 * 1024, /^(?:text|application)\/javascript\b/, false)
  if (JSON.stringify(await current()) !== JSON.stringify(first)) throw new Error()
  const ready =
    first.channel === "ready" &&
    (first.selected === "bundled" ? first.revision === first.server : first.selected === first.revision)
  const confirmed =
    expected === undefined
      ? ready || (["disabled", "empty"].includes(first.channel) && first.revision === first.server)
      : ready && first.selected === expected && (expected === "bundled" || first.manifest === manifest)
  const { index, boot, generation, ...status } = first
  console.log(JSON.stringify({ ...status, confirmed }))
  if (!confirmed) process.exitCode = 2
}

try {
  await observe()
} catch {
  console.error("Cannot verify Web. Check readiness, the client channel and whether a deployment is changing.")
  process.exitCode = 1
}
