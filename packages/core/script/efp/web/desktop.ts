import { Redacted } from "effect"

/** Read a bounded private frame. The CLI validates the complete broker schema before use. */
export function desktopFrame(stop: () => void) {
  const input = process.stdin
  input.once("end", stop)
  input.once("close", stop)
  input.once("error", stop)
  return new Promise<Redacted.Redacted<string> | undefined>((resolve, reject) => {
    let bytes = Buffer.alloc(0)
    const timer = setTimeout(fail, 10_000)
    function cleanup() {
      input.off("data", data)
      input.off("end", fail)
      input.off("close", fail)
      input.off("error", fail)
      clearTimeout(timer)
    }
    function fail() {
      cleanup()
      reject(new Error("Invalid Desktop bootstrap"))
    }
    function data(chunk: Buffer) {
      if (bytes.length + chunk.length > 40 * 1024 + 1) return fail()
      bytes = Buffer.concat([bytes, chunk])
      const end = bytes.indexOf(10)
      if (end === -1) return
      if (end !== bytes.length - 1 || end === 0) return fail()
      cleanup()
      const line = bytes.toString("utf8", 0, end)
      bytes.fill(0)
      resolve(line === "null" ? undefined : Redacted.make(line))
    }
    input.once("end", fail)
    input.once("close", fail)
    input.once("error", fail)
    input.on("data", data)
  })
}
