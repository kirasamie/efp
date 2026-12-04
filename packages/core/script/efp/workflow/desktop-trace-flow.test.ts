import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EfpWorkflowTraceSnapshot } from "@opencode/schema/efp-session-trace"
import { WorkflowRepository, WorkflowRun, WorkflowRunEventPage } from "@opencode/schema/efp-workflow"
import { startWorkflowServer } from "../workflow-server"

const origin = "http://127.0.0.1:4176"
const traceHeaders = { origin, "x-efp-client": "workflow", "content-type": "application/json" }

test("bounds a linked Desktop trace to its message and replays its saved cursor after restart", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "efp-linked-session-")))
  const cursors: (string | null)[] = []
  let moved = false
  let background: "started" | "finished" | undefined
  let worktree: { repoId: string; revision: string } | undefined
  const sessionId = "ses_fixture"
  const messageId = "msg_target"
  const options = {
    repoRoot: root,
    webOrigin: origin,
    dbPath: join(root, "workflow.sqlite"),
    desktopTrace: {
      port: 28901,
      password: Redacted.make("test-key"),
      fetch: async (target: string) => {
        const url = new URL(target)
        if (!url.pathname.endsWith("/efp-trace"))
          return Response.json({ data: { id: sessionId, location: { directory: root } } })
        const after = url.searchParams.get("after")
        if (background) {
          const process = (kind: string, operationId: string, sequence: number) => ({
            kind,
            operationId,
            sequence,
            occurredAt: sequence,
            category: "test",
          })
          return Response.json({
            events:
              background === "started"
                ? [
                    { kind: "input", messageId, sequence: 10, occurredAt: 10, worktree },
                    process("process.failed", "shell_prior", 11),
                    process("process.started", "shell_owned", 12),
                    { kind: "execution.succeeded", sequence: 13, occurredAt: 13 },
                  ]
                : [
                    { kind: "input", messageId: "msg_next", sequence: 14, occurredAt: 14 },
                    process("process.started", "shell_next", 15),
                    process("process.failed", "shell_next", 16),
                    { ...process("process.failed", "shell_owned", 17), exitCode: 1 },
                  ],
            through: background === "started" ? 13 : 17,
            more: false,
          })
        }
        if (moved) {
          return Response.json({
            events: [{ kind: "scope.changed", sequence: 1, occurredAt: 1 }],
            through: 2,
            more: false,
          })
        }
        cursors.push(after)
        return Response.json(
          after === null
            ? {
                events: [{ kind: "input", messageId: "msg_prior", sequence: 1, occurredAt: 1 }],
                through: 2,
                more: true,
              }
            : {
                events: [
                  { kind: "input", messageId, sequence: 3, occurredAt: 3, worktree },
                  {
                    kind: "step.started",
                    messageId: "msg_step",
                    sequence: 4,
                    occurredAt: 4,
                    agentId: "build",
                    providerId: "fixture",
                    modelId: "text",
                  },
                  { kind: "execution.succeeded", sequence: 5, occurredAt: 5 },
                  { kind: "input", messageId: "msg_next", sequence: 6, occurredAt: 6 },
                ],
                through: 7,
                more: false,
              },
        )
      },
    },
  }
  const decode = Schema.decodeUnknownSync(EfpWorkflowTraceSnapshot, { onExcessProperty: "error" })
  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  }
  const git = (...args: string[]) => {
    const child = Bun.spawnSync(
      [
        "git",
        "-C",
        root,
        "-c",
        "user.name=EFP",
        "-c",
        "user.email=efp@example.test",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=" + join(root, "no-hooks"),
        ...args,
      ],
      { env: gitEnv },
    )
    if (child.exitCode !== 0) throw new Error(child.stderr.toString())
  }

  try {
    git("init", "--template=", "-b", "develop")
    git("commit", "--allow-empty", "-m", "fixture")
    let runId: string
    const trace = (url: URL, body?: object, headers = traceHeaders) =>
      fetch(new URL("/api/efp/runs/" + runId + "/desktop-trace", url), {
        method: body ? "POST" : "GET",
        headers,
        body: body ? JSON.stringify(body) : undefined,
      })
    const bind = { action: "bind", sessionId, messageId }
    const first = startWorkflowServer(0, undefined, options)
    try {
      const repository = Schema.decodeUnknownSync(WorkflowRepository)(
        await (await fetch(new URL("/api/efp/repository", first.url))).json(),
      )
      worktree = { repoId: repository.repoId, revision: repository.baseRevision }
      const opened = await fetch(new URL("/api/efp/runs", first.url), {
        method: "POST",
        headers: traceHeaders,
        body: JSON.stringify({
          repoId: repository.repoId,
          expectedBaseRevision: repository.baseRevision,
          requestId: "open",
          task: "Fixture trace",
        }),
      })
      expect(opened.status).toBe(201)
      runId = Schema.decodeUnknownSync(WorkflowRun)(await opened.json()).runId
      expect((await trace(first.url, bind, { ...traceHeaders, origin: "https://foreign.example" })).status).toBe(403)
      expect(decode(await (await trace(first.url)).json())).toEqual({ binding: null, events: [] })
      moved = true
      expect((await trace(first.url, bind)).status).toBe(409)
      expect(decode(await (await trace(first.url)).json()).binding).toBeNull()
      moved = false
      const linked = decode(await (await trace(first.url, bind)).json())
      expect(linked).toEqual({ binding: { sessionId, messageId, through: 2, status: "awaiting-message" }, events: [] })
      expect(decode(await (await trace(first.url, bind)).json())).toEqual(linked)
      expect(
        decode(await (await trace(first.url, { ...bind, messageId: "msg_other" })).json()).binding?.messageId,
      ).toBe("msg_other")
      expect(decode(await (await trace(first.url, bind)).json())).toEqual(linked)
    } finally {
      await first.stop(true)
    }

    const second = startWorkflowServer(0, undefined, options)
    try {
      const events = (after = 0, limit = 20) =>
        fetch(new URL("/api/efp/runs/" + runId + "/events?after=" + after + "&limit=" + limit, second.url), {
          headers: traceHeaders,
        }).then(async (response) => {
          expect(response.status).toBe(200)
          return Schema.decodeUnknownSync(WorkflowRunEventPage, { onExcessProperty: "error" })(await response.json())
        })
      const savedWorktree = worktree
      worktree = savedWorktree && { ...savedWorktree, revision: "f".repeat(40) }
      expect((await trace(second.url, { action: "sync" })).status).toBe(409)
      worktree = undefined
      expect((await trace(second.url, { action: "sync" })).status).toBe(409)
      worktree = savedWorktree
      using db = new Database(options.dbPath, { create: false })
      db.exec(`CREATE TRIGGER reject_desktop_journal BEFORE INSERT ON efp_run_desktop_events_v1
        BEGIN SELECT RAISE(ABORT, 'fixture journal write failed'); END`)
      expect((await trace(second.url, { action: "sync" })).status).toBe(503)
      expect(decode(await (await trace(second.url)).json()).binding?.through).toBe(2)
      expect((await events()).items.map((event) => event.type)).toEqual(["run.accepted"])
      db.exec("DROP TRIGGER reject_desktop_journal")

      const [firstSync, retry] = await Promise.all([
        trace(second.url, { action: "sync" }),
        trace(second.url, { action: "sync" }),
      ])
      const saved = decode(await firstSync.json())
      expect(decode(await retry.json())).toEqual(saved)
      expect(saved.binding).toEqual({ sessionId, messageId, through: 5, status: "closed" })
      expect(saved.events.map((event) => event.sequence)).toEqual([3, 4, 5])
      expect(decode(await (await trace(second.url, { action: "sync" })).json())).toEqual(saved)
      expect(cursors.filter((cursor) => cursor === null)).toEqual([null, null, null])
      expect(cursors.slice(3).every((cursor) => cursor === "2")).toBe(true)
      expect(cursors.length).toBeGreaterThanOrEqual(4)
      expect((await trace(second.url, { ...bind, messageId: "msg_other" })).status).toBe(409)
      const firstPage = await events(0, 2)
      expect(firstPage.nextAfter).toBe(2)
      const secondPage = await events(2, 2)
      expect(secondPage.nextAfter).toBeNull()
      const projected = [...firstPage.items, ...secondPage.items]
      expect(projected.map((event) => [event.sequence, event.type, event.desktop?.sequence])).toEqual([
        [1, "run.accepted", undefined],
        [2, "desktop.trace.recorded", 3],
        [3, "desktop.trace.recorded", 4],
        [4, "desktop.trace.recorded", 5],
      ])
      expect(projected.flatMap((event) => (event.desktop ? [event.desktop] : []))).toEqual([...saved.events])

      const stop = () =>
        fetch(new URL("/api/efp/runs/" + runId + "/commands", second.url), {
          method: "POST",
          headers: traceHeaders,
          body: JSON.stringify({ command: "stop", expectedSequence: 4, requestId: "stop-with-desktop-trace" }),
        })
      const stopped = await stop()
      expect(stopped.status).toBe(200)
      expect(await (await stop()).json()).toEqual(await stopped.json())
      expect((await events(4)).items.map((event) => [event.sequence, event.type])).toEqual([[5, "run.stopped"]])

      // Emulate pre-journal data: native rows exist and an old command is already committed.
      db.query("DELETE FROM efp_run_desktop_events_v1 WHERE run_id = ?").run(runId)
      db.query("DELETE FROM efp_run_events_v1 WHERE run_id = ? AND event_type = 'desktop.trace.recorded'").run(runId)
      const recovered = await events(5)
      expect(recovered.items.map((event) => [event.sequence, event.desktop?.sequence])).toEqual([
        [6, 3],
        [7, 4],
        [8, 5],
      ])
      expect(await events(5)).toEqual(recovered)

      // An older trace can have more events than the journal serves in one write batch.
      db.query(
        "WITH RECURSIVE seq(n) AS (SELECT 100 UNION ALL SELECT n + 1 FROM seq WHERE n < 239) " +
          "INSERT INTO efp_desktop_trace_events_v1 (run_id, seq, payload) " +
          "SELECT ?, n, json_object('sequence', n, 'occurredAt', n, 'kind', 'execution.succeeded') FROM seq",
      ).run(runId)
      const importedCount = () =>
        db
          .query<
            { count: number },
            [string]
          >("SELECT count(*) AS count FROM efp_run_desktop_events_v1 WHERE run_id = ?")
          .get(runId)?.count
      const older = await events(8, 100)
      expect(older.nextAfter).toBe(108)
      expect(importedCount()).toBe(131)
      const newer = await events(108, 100)
      expect(newer.nextAfter).toBeNull()
      expect(new Set([...older.items, ...newer.items].map((event) => event.desktop?.sequence)).size).toBe(140)
      expect(importedCount()).toBe(143)
    } finally {
      await second.stop(true)
    }

    background = "started"
    const third = startWorkflowServer(0, undefined, options)
    try {
      const repository = Schema.decodeUnknownSync(WorkflowRepository)(
        await (await fetch(new URL("/api/efp/repository", third.url))).json(),
      )
      const opened = await fetch(new URL("/api/efp/runs", third.url), {
        method: "POST",
        headers: traceHeaders,
        body: JSON.stringify({
          repoId: repository.repoId,
          expectedBaseRevision: repository.baseRevision,
          requestId: "background",
          task: "Fixture background test",
        }),
      })
      expect(opened.status).toBe(201)
      runId = Schema.decodeUnknownSync(WorkflowRun)(await opened.json()).runId
      const saved = decode(await (await trace(third.url, bind)).json())
      expect(saved.binding).toEqual({ sessionId, messageId, through: 13, status: "finishing" })
      expect(saved.events.map((event) => event.sequence)).toEqual([10, 12, 13])
    } finally {
      await third.stop(true)
    }

    background = "finished"
    const fourth = startWorkflowServer(0, undefined, options)
    try {
      const sync = () => trace(fourth.url, { action: "sync" })
      const saved = decode(await (await sync()).json())
      expect(saved.binding).toEqual({ sessionId, messageId, through: 17, status: "closed" })
      expect(saved.events.map((event) => event.sequence)).toEqual([10, 12, 13, 17])
      expect(saved.events.at(-1)).toMatchObject({ kind: "process.failed", category: "test", exitCode: 1 })
      expect(decode(await (await sync()).json())).toEqual(saved)
    } finally {
      await fourth.stop(true)
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 15_000)
