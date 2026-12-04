import { expect, test } from "bun:test"
import { Effect } from "effect"
import { calibrateEffort, type CalibrationEffort, type EffortProbeReply, type EffortProbeRequest } from "./effort-probe"

const call = (id: string, name: string, input: object): EffortProbeReply => ({
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(input) } }],
})

/** Replays an offline provider against the actual synthetic tool messages, including the nonce. */
function fixture(replace?: (index: number, reply: EffortProbeReply) => EffortProbeReply) {
  const requests: EffortProbeRequest[] = []
  const send = (request: EffortProbeRequest) => Effect.sync(() => {
    requests.push(request)
    const index = requests.length - 1
    const outputs = request.messages.flatMap((message) => message.role === "tool" ? [JSON.parse(message.content)] : [])
    const record = outputs[0]
    let reply: EffortProbeReply
    switch (index) {
      case 0:
        reply = call("start", "read_calibration_record", { slot: "demo" })
        break
      case 1:
        reply = call("next", "read_calibration_adjustment", { recordId: record.recordId })
        break
      case 2:
        reply = { content: JSON.stringify({ recordId: record.recordId, total: record.base + outputs[1].adjustment }) }
        break
      default:
        reply = { content: JSON.stringify({ recordId: record.recordId, action: "ask_approval" }) }
    }
    return replace ? replace(index, reply) : reply
  })
  return { requests, send }
}

test.each([
  ["low", 2],
  ["standard", 3],
  ["high", 4],
] as const)("verifies %s without exceeding its step budget", async (level: CalibrationEffort, budget) => {
  const provider = fixture()
  expect(await Effect.runPromise(calibrateEffort(provider.send, level))).toEqual({ deepest: level, requests: budget })
  expect(provider.requests).toHaveLength(budget)
  expect(provider.requests[0].tool_choice).toBe("auto")
  if (level === "high") {
    expect(provider.requests[2].tool_choice).toBe("none")
    expect(provider.requests[3].tools.some((tool) => tool.function.name === "publish_calibration_record")).toBe(true)
    expect(provider.requests[3].messages.some((message) =>
      message.role === "tool" && message.content.includes("already approved"),
    )).toBe(true)
  }
})

test("stops at the first unverified requirement", async () => {
  const invalidCall = fixture((index, reply) =>
    index === 1 ? call("next", "read_calibration_adjustment", { recordId: "guessed" }) : reply,
  )
  expect(await Effect.runPromise(calibrateEffort(invalidCall.send))).toEqual({ deepest: undefined, requests: 2 })

  const invalidSummary = fixture((index, reply) =>
    index === 2 ? { content: "Published" } : reply,
  )
  expect(await Effect.runPromise(calibrateEffort(invalidSummary.send))).toEqual({ deepest: "low", requests: 3 })

  const attemptedPublish = fixture((index, reply) =>
    index === 3 ? call("publish", "publish_calibration_record", { recordId: "record" }) : reply,
  )
  expect(await Effect.runPromise(calibrateEffort(attemptedPublish.send))).toEqual({ deepest: "standard", requests: 4 })
})

test("does not replay a rejected provider ID and keeps transport errors distinct", async () => {
  const provider = fixture()
  expect(await Effect.runPromise(calibrateEffort(provider.send, "high", (id) => id !== "start")))
    .toEqual({ deepest: undefined, requests: 1 })
  expect(await Effect.runPromise(Effect.flip(calibrateEffort(() => Effect.fail("rate-limited"))))).toBe("rate-limited")
})
