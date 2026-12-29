import { spawn, execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { createInterface } from "node:readline"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { createHash, randomUUID, randomBytes } from "node:crypto"
const bun = process.execPath
const repo = fileURLToPath(new URL("../../", import.meta.url))
const packaged = process.argv.includes("--packaged")
const delegationOnly = process.argv.includes("--delegation-only")
const bundle = process.argv.find((arg) => arg.startsWith("--package-dir="))
const packagedDirectory = bundle ? resolve(bundle.slice("--package-dir=".length)) : join(repo, "dist", "desktop", "app")
const cli = packaged ? join(packagedDirectory, "resources", "opencode-cli.exe") : bun
if (packaged && !existsSync(cli)) throw Error("Build EFP Desktop before running the packaged sidecar smoke.")
const upgradeArg = process.argv.find((arg) => arg.startsWith("--upgrade-from="))
const previousCli = upgradeArg ? join(resolve(upgradeArg.slice("--upgrade-from=".length)), "resources", "opencode-cli.exe") : cli
if (upgradeArg && (!packaged || !existsSync(previousCli)))
  throw Error("Pass --packaged and the previous unpacked Desktop release directory for an upgrade smoke.")
if (upgradeArg && delegationOnly) throw Error("An upgrade requires the full Desktop sidecar scenario.")

/** Desktop releases can share a display version while shipping different CLI builds. */
function bundledVersion(executable) {
  const version = readFileSync(join(dirname(executable), "opencode-cli.version"), "utf8").trim()
  assert.ok(version, "Missing packaged CLI version")
  return version
}
const previousVersion = upgradeArg && bundledVersion(previousCli)
const currentVersion = upgradeArg && bundledVersion(cli)
if (upgradeArg) assert.notEqual(currentVersion, previousVersion, "An upgrade requires two different CLI builds")

// Hosted Windows runners can provide an 8.3 TEMP alias. The editor accepts only canonical roots.
const home = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "efp-desktop-edit-")))
const project = join(home, "project")
mkdirSync(project)
const model = { id: "fixture/chat", providerID: "efp-desktop" }
const alternate = { ...model, id: "fixture/alternate" }
const worker = { ...model, id: "fixture/worker" }
const allowed = [model.id, alternate.id, worker.id]
const token = randomBytes(32).toString("base64url"),
  password = randomBytes(32).toString("base64url"),
  revision = randomUUID()
const basic = Buffer.from("opencode:" + password).toString("base64")
const calls = []
let manualStep = 0
const codingCalls = []
const delegationCalls = []
const lowCalls = []
let workerReceivedParentPrompt = false
const usage = {
  low: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  handoff: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
  worker: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
  decision: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
}
const server = createServer(async (req, res) => {
  if (
    req.headers.authorization !== "Bearer " + token ||
    req.headers["x-efp-profile-revision"] !== revision ||
    req.url !== "/v1/chat/completions"
  ) {
    res.writeHead(401).end("{}")
    return
  }
  const input = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString())
  calls.push(input.model)
  if (!allowed.includes(input.model)) {
    res.writeHead(422).end("{}")
    return
  }
  const hasInput = (marker) =>
    input.messages?.some((part) => part.role === "user" && JSON.stringify(part.content)?.includes(marker))
  if (hasInput("EFP unavailable fixture")) {
    res.writeHead(404, { "content-type": "application/json" }).end('{"error":{"message":"Fixture unavailable"}}')
    return
  }

  if (input.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" })
    const out = (delta, reason, usage) =>
      "data: " +
      JSON.stringify({
        id: "chatcmpl-fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: input.model,
        choices: [{ index: 0, delta, finish_reason: reason }],
        ...(usage ? { usage } : {}),
      }) +
      "\n\n"

    const done = "data: [DONE]\n\n"
    const finish = (text, counters = { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 }) =>
      res.end(out({ role: "assistant", content: text }, null) + out({}, "stop", counters) + done)
    const tool = (id, name, args, counters) =>
      res.end(
        out(
          {
            role: "assistant",
            tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
          },
          null,
        ) +
          out({}, "tool_calls", counters) +
          done,
      )
    if (hasInput("EFP default approval fixture")) {
      if (input.messages.some((part) => part.role === "tool")) return finish("Default approval fixture finished")
      return tool("call_default_edit", "edit", { path: "preview.ts", oldString: "before", newString: "after" })
    }
    if (hasInput("EFP low greeting fixture")) {
      lowCalls.push(input.model)
      return finish("Hello from the Low fixture", usage.low)
    }
    if (hasInput("Manual child fixture")) return finish("Manual review complete", usage.worker)
    if (hasInput("Manual delegation fixture")) {
      const step = manualStep++
      if (step > 1) {
        const reviewed = input.messages.some(
          (part) => part.role === "tool" && JSON.stringify(part.content)?.includes("Manual review complete"),
        )
        return finish(reviewed ? "Manual handoff complete" : "Missing Manual result", usage.decision)
      }
      return tool(
        "call_manual_" + step,
        "subagent",
        {
          agent: "general",
          description: "Manual review",
          prompt: "Manual child fixture",
          ...(step === 0 ? { model: model.providerID + "/" + model.id } : {}),
        },
        usage.handoff,
      )
    }
    if (hasInput("EFP worker fixture")) {
      delegationCalls.push(input.model)
      workerReceivedParentPrompt ||= input.messages.some((part) =>
        JSON.stringify(part.content)?.includes("EFP delegation fixture"),
      )
      return finish("Worker finished the fixture", usage.worker)
    }
    if (hasInput("EFP delegation fixture")) {
      const step = delegationCalls.filter((id) => id !== worker.id).length
      delegationCalls.push(input.model)
      if (step === 2) {
        const sawResult = input.messages.some(
          (part) => part.role === "tool" && JSON.stringify(part.content)?.includes("Worker finished the fixture"),
        )
        return finish(sawResult ? "Decision received the worker result" : "Missing worker result", usage.decision)
      }
      if (!input.tools?.some((item) => item.function?.name === "subagent"))
        return finish("Native subagent tool is absent")
      return tool(
        "call_worker_" + step,
        "subagent",
        {
          agent: "general",
          description: "Review synthetic greeting",
          prompt: "EFP worker fixture: report that you completed this read-only test.",
          ...(step === 0 ? { model: model.providerID + "/" + model.id } : {}),
        },
        usage.handoff,
      )
    }

    const task = input.messages?.some(
      (message) => message.role === "user" && JSON.stringify(message.content)?.includes("EFP coding fixture"),
    )
    if (task && input.tools?.some((tool) => tool.function?.name === "question")) {
      const step = codingCalls.length
      codingCalls.push(input.model)
      const commands = [
        [
          "question",
          {
            questions: [
              {
                header: "Greeting",
                question: "Which greeting should we use?",
                options: [
                  { label: "hello", description: "Use hello" },
                  { label: "hi", description: "Use hi" },
                ],
              },
            ],
          },
        ],
        ["edit", { path: "greeting.ts", oldString: "goodbye", newString: "hello" }],
        ["shell", { command: "bun test greeting.test.ts" }],
      ]
      const call = commands[step]
      if (call) {
        if (!input.tools.some((tool) => tool.function?.name === call[0]))
          return res.end(
            out({ role: "assistant", content: "Expected fixture tool is unavailable" }, null) +
              out({}, "stop") +
              "data: [DONE]\n\n",
          )
        return res.end(
          out(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_fixture_" + step,
                  type: "function",
                  function: { name: call[0], arguments: JSON.stringify(call[1]) },
                },
              ],
            },
            null,
          ) +
            out({}, "tool_calls") +
            "data: [DONE]\n\n",
        )
      }
    }

    res.end(
      out({ role: "assistant", content: "fixture ok" }, null) +
        out({}, "stop", { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 }) +
        "data: [DONE]\n\n",
    )
    return
  }
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      id: "chatcmpl-fixture",
      object: "chat.completion",
      created: 1,
      model: model.id,
      choices: [{ index: 0, message: { role: "assistant", content: "fixture ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    }),
  )
})
let proc

/** Closes the sidecar over stdin, terminating it if it fails to exit within its grace period. */
async function stop() {
  const child = proc
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve, reject) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000)
    const deadline = setTimeout(() => reject(Error("CLI did not exit after termination")), 10_000)
    child.once("close", () => {
      clearTimeout(force)
      clearTimeout(deadline)
      resolve()
    })
    child.stdin.end()
  })
}

/** Runs the selected sidecar against a private repository, profile and local model fixture. */
async function run() {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|SYSTEMDRIVE)$/i.test(name),
    ),
  )
  Object.assign(env, {
    OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    BUN_NO_ENV_FILE: "1",
    OPENCODE_TEST_HOME: home,
  })
  for (const name of ["DATA", "STATE", "CONFIG", "CACHE"]) {
    env["XDG_" + name + "_HOME"] = join(home, name)
    mkdirSync(env["XDG_" + name + "_HOME"], { recursive: true })
  }
  let endpoint, stderr
  /** Starts a new sidecar process using the same profile across reopens. */
  async function start(profileRevision, executable = cli) {
    proc = spawn(
      executable,
      [
        ...(packaged ? [] : ["--define=OPENCODE_CHANNEL=" + JSON.stringify("efp"), "src/index.ts"]),
        "--print-logs",
        "serve",
        "--stdio",
        "--efp-desktop-broker",
        "--hostname",
        "127.0.0.1",
        "--port",
        "0",
      ],
      {
        cwd: join(repo, "packages/cli"),
        env,
        stdio: "pipe",
        windowsHide: true,
      },
    )
    stderr = ""
    proc.stderr.on("data", (ch) => {
      stderr = (stderr + ch).slice(-6000)
    })
    const lines = createInterface({ input: proc.stdout })
    proc.stdin.on("error", () => {})
    proc.stdin.write(
      JSON.stringify({
        url: "http://127.0.0.1:" + server.address().port,
        token,
        revision: profileRevision,
        modelId: model.id,
        modelIds: [alternate.id, worker.id],
        autoModels: { low: worker.id, standard: alternate.id },
        autoWorkerModels: { standard: worker.id },
      }) + "\n",
    )
    endpoint = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("CLI readiness timeout")), 45000)
      lines.once("line", (line) => {
        clearTimeout(timeout)
        try {
          const url = new URL(JSON.parse(line).url)
          if (url.href !== url.origin + "/" || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port)
            throw Error("Unexpected CLI origin")
          resolve(url.origin)
        } catch (e) {
          reject(e)
        }
      })
      proc.once("error", (error) => {
        clearTimeout(timeout)
        reject(error)
      })
      proc.once("close", () => {
        clearTimeout(timeout)
        reject(Error("CLI closed: " + stderr))
      })
    })
  }
  writeFileSync(join(project, "greeting.ts"), 'export const greeting = "goodbye"\n')
  writeFileSync(
    join(project, "greeting.test.ts"),
    'import { test, expect } from "bun:test"\nimport { greeting } from "./greeting"\ntest("greeting", () => expect(greeting).toBe("hello"))\n',
  )
  const cleanGitEnv = {
    ...env,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  }
  for (const args of [
    ["init", "--template=", "-b", "develop"],
    ["add", "greeting.ts", "greeting.test.ts"],
    ["commit", "-m", "fixture"],
  ]) {
    execFileSync(
      "git",
      [
        "-C",
        project,
        "-c",
        "user.name=EFP",
        "-c",
        "user.email=efp@example.test",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=" + join(home, "no-hooks"),
        ...args,
      ],
      { env: cleanGitEnv, stdio: "ignore", windowsHide: true },
    )
  }
  await start(revision, previousCli)
  const request = async (path, body) => {
    const res = await fetch(endpoint + path, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Basic " + basic,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    })
    return { status: res.status, result: await res.text() }
  }
  /** Check the live process against its own package before reading the shared fixture profile. */
  async function ready(version) {
    let info
    for (let i = 0; i < 60; i++) {
      info = await request("/api/info")
      if (info.status === 200) break
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    if (info.status !== 200) throw Error("App did not boot: " + info.status)
    if (!version) return
    const running = JSON.parse(info.result)
    assert.equal(running.pid, proc.pid, "Unexpected sidecar process")
    assert.equal(running.version, version, "Running CLI differs from the packaged version")
  }
  await ready(previousVersion)
  // Probe the actual packaged server before asking a model to edit anything in the fixture.
  if (!delegationOnly && !upgradeArg) {
    const file = join(project, "workspace.ts")
    const original = "\uFEFFconst workspace = 1\r\n"
    const edited = "\uFEFFconst workspace = 2\r\n"
    writeFileSync(file, original)
    const query = new URLSearchParams({ "location[directory]": project, path: "workspace.ts" })
    const update = (expected, content) => request("/api/experimental/fs/update?" + query, {
      payload: { expectedSha256: createHash("sha256").update(expected).digest("hex"), content },
    })
    const saved = await update(original, edited)
    if (saved.status !== 200) {
      // Only emit fixed error labels and comparisons. Never dump a server response or a host path.
      const reason = [
        "Invalid editor path",
        "An explicit local directory is required",
        "Expected an existing local UTF-8 text file of at most 2 MiB",
        "Could not safely update the file",
        "InvalidRequestError",
      ].find((message) => saved.result.includes(message)) ?? "unknown"
      try {
        const stat = await lstat(file)
        const handle = await open(file, "r")
        try {
          const opened = await handle.stat()
          const changed = ["dev", "ino", "size", "mtimeMs", "ctimeMs"].filter((key) => stat[key] !== opened[key])
          console.error("Editor fixture", {
            canonicalProject: !relative(project, await realpath(project)),
            canonicalFile: !relative(file, await realpath(file)),
            singleLink: stat.nlink === 1 && opened.nlink === 1,
            changed,
          })
        } finally {
          await handle.close()
        }
      } catch {
        console.error("Editor fixture diagnostics unavailable")
      }
      assert.fail("Workspace update returned HTTP " + saved.status + " (" + reason + ")")
    }
    assert.equal(JSON.parse(saved.result).data.status, "saved")
    assert.equal(readFileSync(file, "utf8"), edited)
    const conflict = await update(original, original)
    assert.equal(conflict.status, 200, "Workspace conflict returned HTTP " + conflict.status)
    assert.deepEqual(JSON.parse(conflict.result).data, { status: "conflict", content: edited })
    const create = async (path, kind) => {
      const query = new URLSearchParams({ "location[directory]": project, path })
      const response = await request("/api/experimental/fs/create?" + query, { payload: { kind } })
      assert.equal(response.status, 200, "Workspace create " + kind + " returned HTTP " + response.status)
      return JSON.parse(response.result).data.status
    }
    assert.equal(await create("examples", "directory"), "created")
    assert.equal(await create("examples/hello.ts", "file"), "created")
    assert.equal(readFileSync(join(project, "examples", "hello.ts"), "utf8"), "")
    assert.equal(await create("workspace.ts", "file"), "exists")
    assert.equal(readFileSync(file, "utf8"), edited)
    console.log("PASS Workspace: exclusive folder/file creation, BOM and CRLF, conflict snapshot")
  }
  let listed
  for (let i = 0; i < 20; i++) {
    listed = await request("/api/provider/efp-desktop")
    if (listed.status === 200) break
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  if (listed.status !== 200) throw Error("Provider did not become ready: " + listed.status)
  let result
  for (let i = 0; i < 20; i++) {
    result = await request("/api/experimental/generate/text", { model, prompt: "Synthetic EFP fixture" })
    if (result.status !== 404) break
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  if (result.status !== 200 || JSON.parse(result.result).data.text !== "fixture ok") {
    for (const path of ["/api/config", "/api/provider/efp-desktop", "/api/model"]) {
      const r = await request(path)
      console.log(path, r.status, r.result.includes("fixture/chat"), r.result.includes("efp-desktop"))
    }
    throw Error("Generate failure: " + result.status + " " + result.result.slice(0, 1000) + " STDERR " + stderr)
  }
  const denied = await request("/api/experimental/generate/text", {
    model: { ...model, id: "fixture/unapproved" },
    prompt: "Synthetic EFP fixture",
  })
  if (denied.status === 200 || calls.length !== 1 || calls[0] !== model.id)
    throw Error("Wrong model escaped the selection")
  const catalog = await request("/api/model")
  if (catalog.status !== 200 || !allowed.every((id) => catalog.result.includes(id)))
    throw Error("Approved models not listed together")
  const auto = { ...model, id: "efp-auto:standard" }
  const low = { ...model, id: "efp-auto:low" }
  if (!catalog.result.includes(auto.id) || !catalog.result.includes(low.id) || catalog.result.includes("efp-auto:high"))
    throw Error("Auto catalogue states are wrong")

  /** Waits for an observable sidecar state without retrying mutations. */
  const eventually = async (stage, check) => {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const value = await check()
      if (value) return value
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw Error("Timed out at " + stage + ". Process log: " + stderr.slice(-1300))
  }

  /** Collects a completed fixture trace with the same bounded paging used by the client. */
  const completedTrace = (id) =>
    eventually("completed trace", async () => {
      const traceRoute = "/api/experimental/session/" + id + "/efp-trace"
      const response = await request(traceRoute)
      if (response.status !== 200) return
      const first = JSON.parse(response.result)
      const events = [...first.events]
      let page = first
      for (let remaining = 20; page.more; remaining--) {
        assert.ok(remaining > 0, "Trace exceeded the maximum number of pages")
        const cursor = page.through
        const next = await request(traceRoute + "?after=" + cursor)
        if (next.status !== 200) return
        page = JSON.parse(next.result)
        assert.ok(Number.isSafeInteger(page.through) && page.through > cursor, "Trace cursor did not advance")
        events.push(...page.events)
      }
      assert.ok(!events.some((event) => event.kind === "execution.failed"), "Fixture execution failed")
      if (events.some((event) => event.kind === "execution.succeeded")) return events
    })

  /** Joins model and agent identity to measured usage by the public assistant message ID. */
  const roleSteps = (events) =>
    events
      .filter((event) => event.kind === "step.started")
      .map((event) => ({
        agentId: event.agentId,
        modelId: event.modelId,
        usage: events.find((end) => end.kind === "step.succeeded" && end.messageId === event.messageId)?.usage,
      }))

  /** Lists durable child sessions owned by the supplied parent. */
  const children = async (id) => {
    const response = await request("/api/session?parentID=" + encodeURIComponent(id))
    assert.equal(response.status, 200)
    return JSON.parse(response.result).data
  }

  /** Compare the actual user and assistant text, excluding tool output and trace metadata. */
  function checkMessages(response, expected) {
    assert.equal(response.status, 200)
    const messages = JSON.parse(response.result).data
    const users = messages.filter((message) => message.type === "user")
    const replies = messages.flatMap((message) =>
      message.type === "assistant" ? message.content.filter((part) => part.type === "text") : [],
    )
    assert.deepEqual(users.map((message) => message.text), [expected.text])
    assert.deepEqual(replies.map((part) => part.text), [expected.reply])
  }

  let original
  if (!delegationOnly) {
    const created = await request("/api/session", {
      model,
      title: "Coding fixture",
      location: { directory: project },
      permissions: [
        { action: "question", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "ask" },
        { action: "shell", resource: "*", effect: "allow" },
      ],
    })
    assert.equal(created.status, 200)
    const id = JSON.parse(created.result).data.id
    const session = "/api/session/" + id
    const text = "EFP coding fixture: choose the greeting, update the source, then run its unit test."
    const prompt = await request(session + "/prompt", { text, efpModel: auto })
    assert.equal(prompt.status, 200)
    const form = await eventually("question", async () => {
      const response = await request(session + "/form")
      if (response.status === 200) return JSON.parse(response.result).data[0]
    })
    assert.equal(form.fields[0].key, "q0")
    assert.match(readFileSync(join(project, "greeting.ts"), "utf8"), /goodbye/)
    assert.equal((await request(session + "/form/" + form.id + "/reply", { answer: { q0: "hello" } })).status, 204)
    const editPermission = await eventually("edit approval", async () => {
      const response = await request(session + "/permission")
      if (response.status === 200) return JSON.parse(response.result).data?.[0]
    })
    assert.match(readFileSync(join(project, "greeting.ts"), "utf8"), /goodbye/)
    assert.match(editPermission.metadata.files[0].patch, /goodbye/)
    assert.match(editPermission.metadata.files[0].patch, /hello/)
    assert.equal(
      (await request(session + "/permission/" + editPermission.id + "/reply", { decision: "once" })).status,
      204,
    )
    const complete = await completedTrace(id)
    assert.ok(
      complete.some((event) => event.kind === "process.succeeded" && event.category === "test" && event.exitCode === 0),
      JSON.stringify(complete),
    )
    assert.ok(complete.some((event) => event.kind === "step.started" && event.modelId === alternate.id))
    assert.deepEqual(codingCalls, Array(4).fill(alternate.id))
    const diff = () => request("/api/vcs/diff?mode=working&location%5Bdirectory%5D=" + encodeURIComponent(project))
    const before = await diff()
    assert.equal(before.status, 200)
    assert.match(before.result, /goodbye/)
    assert.match(before.result, /hello/)
    assert.match(readFileSync(join(project, "greeting.ts"), "utf8"), /hello/)
    if (upgradeArg) {
      original = { id, text, reply: "fixture ok", trace: complete }
      checkMessages(await request(session + "/message"), original)
    }
    await stop()
    await start(revision)
    if (upgradeArg) await ready(currentVersion)
    await eventually("restart", async () => (await request(session)).status === 200)
    const recovered = await request(session + "/message")
    assert.equal(recovered.status, 200)
    assert.match(recovered.result, /fixture ok/)
    if (upgradeArg) checkMessages(recovered, original)
    assert.deepEqual(await completedTrace(id), complete, "Restart must preserve the recorded edit and test evidence")
    await eventually("diff after restart", async () => (await diff()).result.includes("hello"))
    assert.deepEqual(codingCalls, Array(4).fill(alternate.id))
    const previewFile = join(project, "preview.ts")
    writeFileSync(previewFile, 'export const value = "before"\n')
    const defaults = await request("/api/session", {
      model,
      title: "Default approval fixture",
      location: { directory: project },
    })
    assert.equal(defaults.status, 200)
    const defaultSession = "/api/session/" + JSON.parse(defaults.result).data.id
    assert.equal(
      (await request(defaultSession + "/prompt", { text: "EFP default approval fixture", efpModel: auto })).status,
      200,
    )
    const defaultPermission = await eventually("default edit approval", async () => {
      const response = await request(defaultSession + "/permission")
      if (response.status === 200) return JSON.parse(response.result).data?.[0]
    })
    assert.match(defaultPermission.metadata.files[0].patch, /before/)
    assert.match(defaultPermission.metadata.files[0].patch, /after/)
    assert.equal(readFileSync(previewFile, "utf8"), 'export const value = "before"\n')
    assert.equal(
      (await request(defaultSession + "/permission/" + defaultPermission.id + "/reply", { decision: "reject" })).status,
      204,
    )
    assert.equal(readFileSync(previewFile, "utf8"), 'export const value = "before"\n')
  }

  const manual = await request("/api/session", {
    model,
    title: "Manual fixture",
    location: { directory: project },
    permissions: [{ action: "subagent", resource: "general", effect: "allow" }],
  })
  assert.equal(manual.status, 200)
  const manualId = JSON.parse(manual.result).data.id
  const manualSession = "/api/session/" + manualId
  const beforeManual = calls.length
  const manualText = "Manual delegation fixture"
  const manualPrompt = await request(manualSession + "/prompt", { text: manualText, efpModel: alternate })
  assert.equal(manualPrompt.status, 200)
  assert.deepEqual(JSON.parse(manualPrompt.result).data.payload.efpModelPin, { ref: alternate, revision })
  await completedTrace(manualId)
  const manualChildren = await children(manualId)
  assert.equal(manualChildren.length, 1)
  const review = await completedTrace(manualChildren[0].id)
  assert.deepEqual(roleSteps(review), [
    { agentId: "general", modelId: alternate.id, usage: { inputTokens: 7, outputTokens: 3 } },
  ])
  const manualMessages = await request(manualSession + "/message")
  assert.equal(manualMessages.status, 200)
  assert.match(manualMessages.result, /Omit the model argument/)
  assert.match(manualMessages.result, /Manual handoff complete/)
  const upgraded = { id: manualId, text: manualText, reply: "Manual handoff complete" }
  if (upgradeArg) checkMessages(manualMessages, upgraded)
  assert.deepEqual(calls.slice(beforeManual), Array(4).fill(alternate.id))

  const greeting = await request("/api/session", {
    model,
    title: "Low greeting fixture",
    location: { directory: project },
    permissions: [{ action: "subagent", resource: "general", effect: "allow" }],
  })
  assert.equal(greeting.status, 200)
  const lowId = JSON.parse(greeting.result).data.id
  const beforeLow = calls.length
  const greetingResponse = await request("/api/session/" + lowId + "/prompt", {
    text: "EFP low greeting fixture: say hello.",
    efpModel: low,
  })
  assert.equal(greetingResponse.status, 200)
  assert.equal(JSON.parse(greetingResponse.result).data.payload.efpModelPin.workerModelId, undefined)
  const lowTrace = await completedTrace(lowId)
  assert.deepEqual(lowCalls, [worker.id])
  assert.deepEqual(calls.slice(beforeLow), [worker.id])
  assert.deepEqual(await children(lowId), [])
  assert.deepEqual(roleSteps(lowTrace), [
    { agentId: "build", modelId: worker.id, usage: { inputTokens: 3, outputTokens: 2 } },
  ])

  const delegated = await request("/api/session", {
    model,
    title: "Delegation fixture",
    location: { directory: project },
    permissions: [{ action: "subagent", resource: "general", effect: "allow" }],
  })
  assert.equal(delegated.status, 200)
  const decisionId = JSON.parse(delegated.result).data.id
  const decision = "/api/session/" + decisionId
  const beforeStandard = calls.length
  const accepted = await request(decision + "/prompt", {
    text: "EFP delegation fixture. Ask an assigned worker to verify the synthetic greeting.",
    efpModel: auto,
  })
  assert.equal(accepted.status, 200)
  assert.equal(JSON.parse(accepted.result).data.payload.efpModelPin.workerModelId, worker.id)
  const handoff = await eventually("managed Auto delegation", async () => {
    const response = await request(decision + "/message")
    if (response.status === 200 && response.result.includes("Decision received the worker result"))
      return response.result
  })
  assert.match(handoff, /Omit the model argument/)
  assert.deepEqual(delegationCalls, [alternate.id, alternate.id, worker.id, alternate.id])
  const decisionTrace = await completedTrace(decisionId)
  const linked = await children(decisionId)
  assert.equal(linked.length, 1)
  assert.equal(linked[0].parentID, decisionId)
  const workerTrace = await completedTrace(linked[0].id)
  assert.deepEqual(calls.slice(beforeStandard), [alternate.id, alternate.id, worker.id, alternate.id])
  assert.equal(workerReceivedParentPrompt, false)
  assert.deepEqual(roleSteps(decisionTrace), [
    { agentId: "build", modelId: alternate.id, usage: { inputTokens: 5, outputTokens: 1 } },
    { agentId: "build", modelId: alternate.id, usage: { inputTokens: 5, outputTokens: 1 } },
    { agentId: "build", modelId: alternate.id, usage: { inputTokens: 11, outputTokens: 4 } },
  ])
  assert.deepEqual(roleSteps(workerTrace), [
    { agentId: "general", modelId: worker.id, usage: { inputTokens: 7, outputTokens: 3 } },
  ])
  if (delegationOnly) {
    console.log(
      "PASS Desktop Auto evaluation: Low direct, Standard Decision → Worker → Decision, role identities and usage",
    )
    return
  }
  const unavailable = await request("/api/session", {
    model,
    title: "Unavailable fixture",
    location: { directory: project },
  })
  assert.equal(unavailable.status, 200)
  const unavailableId = JSON.parse(unavailable.result).data.id
  const priorCalls = calls.length
  assert.equal(
    (
      await request("/api/session/" + unavailableId + "/prompt", {
        text: "EFP unavailable fixture",
        efpModel: auto,
      })
    ).status,
    200,
  )
  await eventually("unavailable Standard", async () => {
    const response = await request("/api/experimental/session/" + unavailableId + "/efp-trace")
    return (
      response.status === 200 && JSON.parse(response.result).events.some((event) => event.kind === "execution.failed")
    )
  })
  assert.deepEqual(calls.slice(priorCalls), [alternate.id])
  if (upgradeArg) {
    // Reopen the profile left by the newer CLI. Restoring a pre-upgrade copy would lose its session.
    const beforeRollback = calls.length
    await stop()
    await start(revision, previousCli)
    await ready(previousVersion)
    assert.notEqual(original.id, upgraded.id)
    for (const expected of [original, upgraded]) {
      const session = "/api/session/" + expected.id
      const reopened = await request(session)
      assert.equal(reopened.status, 200)
      assert.equal(JSON.parse(reopened.result).data.id, expected.id)
      checkMessages(await request(session + "/message"), expected)
    }
    assert.deepEqual(await completedTrace(original.id), original.trace, "Rollback changed the edit and test evidence")
    assert.equal(calls.length, beforeRollback, "Reopening sessions must not invoke a model")
    console.log(
      `PASS Desktop CLI ${previousVersion} → ${currentVersion} → ${previousVersion}: both sessions reopened with exact prompts and replies`,
    )
  }
  console.log(
    "PASS Desktop sidecar: Auto Standard, HITL, edit, test, reopened session, and fixed Decision → Worker → Decision route",
  )
}
run()
  .finally(async () => {
    try {
      await stop()
    } finally {
      server.close()
      server.closeAllConnections()
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  .catch((error) => {
    console.error(
      error.message.replaceAll(token, "[redacted]").replaceAll(password, "[redacted]").replaceAll(basic, "[redacted]"),
    )
    process.exitCode = 1
  })
