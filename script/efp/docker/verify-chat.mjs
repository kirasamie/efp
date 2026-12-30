import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"

// The CI responder has no provider key. Only the Web container can reach its loopback listener.
export const chat = {
  baseURL: "http://127.0.0.1:37311/v1",
  modelId: "local-default",
  autoModels: { high: "local-decision" },
  autoWorkerModels: { high: "local-worker" },
  budget: {
    currency: "USD",
    limit: 0.12852,
    rates: ["local-default", "local-decision", "local-worker"].map((id) => ({
      id,
      contextTokens: 128000,
      outputTokens: 512,
      pricing: { currency: "USD", inputPerMillion: 1, outputPerMillion: 1 },
    })),
  },
}

export async function responder(port) {
  const { createServer } = await import("node:http")
  let calls = 0
  const server = createServer(async (req, res) => {
    if (req.url === "/count" && req.method === "GET") return res.end(String(calls))
    calls++
    if (req.url !== "/v1/chat/completions" || req.method !== "POST" || req.headers.authorization) {
      return res.writeHead(400).end()
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (
      body.model !== "local-decision" ||
      (body.max_tokens ?? body.max_completion_tokens) !== 512 ||
      (body.stream && !body.stream_options?.include_usage)
    )
      return res.writeHead(422).end()
    const usage = { prompt_tokens: 8, completion_tokens: 8, total_tokens: 16 }
    const base = { id: "chatcmpl-demo", created: 1, model: body.model }
    const message = { role: "assistant", content: "Confirmed in Web" }
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason: "stop" }],
          usage,
        }),
      )
    }
    const frame = (delta, finish_reason, usage) =>
      "data: " +
      JSON.stringify({
        ...base,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason }],
        usage,
      }) +
      "\n\n"
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(frame(message, null) + frame({}, "stop", usage) + "data: [DONE]\n\n")
  })
  await new Promise((ok, fail) => server.once("error", fail).listen(port, "127.0.0.1", ok))
  return server
}

/** Use the regular session API and the public trace. A rejected prompt must never reach the responder. */
export async function conversation({ request, web, headers, id }) {
  const api = async (path, body) =>
    (await request(web, path, { headers, ...(body && { method: "POST", body }) })).json()
  const catalog = (await api("/api/model")).data
  const choice = catalog.find(
    (entry) => entry.providerID === "efp-desktop" && entry.id === "efp-auto:high" && entry.enabled !== false,
  )
  assert.ok(choice, "Auto High missing from the paired Web catalog")
  const model = { providerID: choice.providerID, id: choice.id }
  const session = id ?? (await api("/api/session", { title: "Budget check", model })).data.id
  assert.match(session, /^ses_[\w-]+$/)
  const result = await api("/api/session/" + session + "/prompt", {
    text: id ? "Confirm after restart" : "Confirm this turn",
    efpModel: model,
  })
  assert.equal(result.data.payload.efpModelPin.workerModelId, "local-worker")
  for (let n = 0; ; n++) {
    const trace = await api("/api/experimental/session/" + session + "/efp-trace")
    const terminal = trace.events.filter((event) => ["execution.failed", "execution.succeeded"].includes(event.kind))
    if (terminal.length >= (id ? 2 : 1)) {
      assert.equal(terminal.at(-1).kind, id ? "execution.failed" : "execution.succeeded")
      break
    }
    if (n === 70) throw new Error("Missing execution result")
    await delay(250)
  }
  const history = await api("/api/session/" + session + "/message")
  assert.ok(JSON.stringify(history).includes("Confirmed in Web"), "Missing confirmed Web answer")
  if (id)
    assert.ok(/budget-exhausted|The remaining chat budget/.test(JSON.stringify(history)), "Budget refusal missing")
  const spending = await api("/efp/spending")
  assert.deepEqual(spending, {
    currency: "USD",
    limit: chat.budget.limit,
    recent: [
      {
        session: session.slice(-12),
        currency: "USD",
        limitMicros: 128520,
        remainingMicros: 128504,
        calculatedMicros: 16,
        reservedMicros: 0,
        inputTokens: 8,
        outputTokens: 8,
        requests: 1,
        uncertain: false,
      },
    ],
  })
  return { session, spending }
}

/** Two paired browsers and a replacement container must share one accounting record. */
export async function verifyChat({ compose, request, pair, web, restart }) {
  const count = () =>
    compose(
      "exec",
      "-T",
      "web",
      "node",
      "--input-type=module",
      "-e",
      'console.log(await (await fetch("http://127.0.0.1:37311/count")).text())',
    )
  const listen = () => {
    compose("exec", "-T", "-d", "web", "node", "--input-type=module", "-e", "await (" + responder + ")(37311)")
    const ready = compose(
      "exec",
      "-T",
      "web",
      "node",
      "--input-type=module",
      "-e",
      `
      for (let n = 0; n < 20; n++) {
        const res = await fetch("http://127.0.0.1:37311/count").catch(() => undefined)
        if (res?.ok) { console.log(await res.text()); break }
        await new Promise(resolve => setTimeout(resolve, 100))
      }`,
    )
    assert.equal(ready, "0")
  }
  listen()
  const first = await pair()
  const second = await pair()
  const info = await (await request(web, "/efp/session", { headers: first.headers })).json()
  assert.ok(info.managed && !info.shared)
  await request(web, "/efp/spending", { status: 401, headers: { cookie: first.headers.cookie } })
  await request(web, "/api/integration/other/connect/key", {
    headers: first.headers,
    method: "POST",
    body: {},
    status: 403,
  })
  const result = await conversation({ request, web, headers: first.headers })
  const shared = await request(web, "/efp/spending", { headers: second.headers })
  assert.equal(shared.headers.get("cache-control"), "no-store")
  assert.deepEqual(await shared.json(), result.spending)
  assert.equal(count(), "1")
  await restart()
  listen()
  await request(web, "/efp/spending", { headers: first.headers, status: 401 })
  const next = await pair()
  assert.equal(next.scope, first.scope)
  await conversation({ request, web, headers: next.headers, id: result.session })
  assert.equal(count(), "0")
  console.log("Operator chat verified, two clients, Auto, 8+8 synthetic tokens, one dispatch, none after recreation")
}
