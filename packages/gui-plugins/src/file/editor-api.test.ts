import { expect, test } from "bun:test"
import { Effect } from "effect"
import { OpenCode } from "@opencode/client/promise"
import { saveSource } from "./editor-api"

const base = { text: "start", bom: false, eol: "\n" } as const

function fixture(content?: string) {
  const calls: string[] = []
  const client = OpenCode.make({
    baseUrl: "http://editor.local",
    fetch: Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(resource, init)
      calls.push(request.method)
      if (request.method === "GET") return new Response("later")
      return Response.json({ location: { directory: "/repo" }, data: { status: "conflict", content } })
    }, { preconnect() {} }),
  })
  return { calls, run: () => Effect.runPromise(saveSource({ client, directory: "/repo", path: "a" }, base, "mine")) }
}

test("a conflict compares the exact snapshot in the response without another network read", async () => {
  for (const content of ["", "\uFEFFexternal\r\n"]) {
    const input = fixture(content)
    const result = await input.run()
    expect(input.calls).toEqual(["POST"])
    expect(result).toEqual({ status: "conflict", disk: content
      ? { text: "external\n", eol: "\r\n", bom: true }
      : { ...base, text: "" } })
  }
})

test("older servers without the conflict snapshot still support comparison", async () => {
  const input = fixture()
  expect(await input.run()).toEqual({ status: "conflict", disk: { ...base, text: "later" } })
  expect(input.calls).toEqual(["POST", "GET"])
})

test("invalid conflict bytes never replace the user's draft with an unrelated read", async () => {
  const input = fixture("binary\0")
  await expect(input.run()).rejects.toBeDefined()
  expect(input.calls).toEqual(["POST"])
})
