#!/usr/local/bin/bun
// Invoke only through docker compose exec. The listener is a container-local Unix socket.
const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && args[0] !== "revoke")) {
  console.error("Usage: efp-pair [revoke]")
  process.exit(1)
}
const action = args[0] ?? "pair"
const response = await fetch("http://localhost/" + action, {
  unix: "/tmp/efp-control.sock",
  method: "POST",
  redirect: "error",
  signal: AbortSignal.timeout(5000),
})
if (action === "pair" && response.status === 403) {
  console.error("Pairing is disabled for this Web origin. Use the configured owner login.")
  process.exit(1)
}
if (!response.ok) throw new Error("EFP Web control unavailable")
console.log(await response.text())
