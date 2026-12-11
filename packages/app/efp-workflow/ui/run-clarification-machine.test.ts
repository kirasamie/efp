import { WorkflowRunClarification } from "@opencode/schema/efp-workflow"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { clarificationView, transitionClarification, type ClarificationState } from "./run-clarification-machine"

const decodeSnapshot = Schema.decodeUnknownSync(WorkflowRunClarification)
const accepted = decodeSnapshot({
  runId: "run-fixture",
  status: "accepted",
  asOfSequence: 1,
  canRequestClarification: true,
  checkpoint: null,
})
const awaiting = decodeSnapshot({
  runId: accepted.runId,
  status: "awaiting-input",
  asOfSequence: 2,
  canRequestClarification: false,
  checkpoint: {
    schemaVersion: 1,
    checkpointId: "checkpoint-fixture",
    reason: "task-ambiguous",
    question: "Какой результат ожидается?",
    requestedAt: 12,
    requestedSequence: 2,
    answer: null,
  },
})

test("accepts newer polled checkpoints and preserves an in-flight answer", () => {
  const ready: ClarificationState = { type: "ready", snapshot: accepted }
  const observed = transitionClarification(ready, { type: "snapshot-observed", snapshot: awaiting })
  expect(clarificationView(observed).showAnswer).toBe(true)
  expect(transitionClarification(observed, { type: "snapshot-observed", snapshot: accepted })).toBe(observed)
  const sending = transitionClarification(observed, { type: "answer", id: "request", text: "Продолжай" })
  expect(transitionClarification(sending, { type: "snapshot-observed", snapshot: accepted })).toBe(sending)
})

test("retries an uncertain answer with its original request ID, sequence and text", () => {
  const ready: ClarificationState = { type: "ready", snapshot: awaiting }
  const sending = transitionClarification(ready, { type: "answer", id: "original", text: "  Тесты должны пройти.  " })
  expect(sending).toMatchObject({
    type: "sending",
    input: {
      requestId: "original",
      expectedSequence: 2,
      checkpointId: "checkpoint-fixture",
      answer: "Тесты должны пройти.",
    },
  })
  expect(transitionClarification(sending, { type: "answer", id: "duplicate", text: "Другое" })).toBe(sending)
  const failed = transitionClarification(sending, {
    type: "failed",
    id: "original",
    uncertain: true,
    message: "Таймаут",
  })
  expect(clarificationView(failed)).toMatchObject({ enabled: false, retryLabel: "Повторить отправку" })
  const retry = transitionClarification(failed, { type: "retry", id: "retry" })
  expect(retry).toMatchObject({
    type: "sending",
    id: "retry",
    input: { requestId: "original", answer: "Тесты должны пройти." },
  })
  expect(transitionClarification(retry, { type: "write-succeeded", id: "original", nextId: "stale" })).toBe(retry)
  const refresh = transitionClarification(retry, { type: "write-succeeded", id: "retry", nextId: "fresh" })
  expect(refresh).toMatchObject({ type: "reading", id: "fresh", notice: "Ответ сохранён." })
})

test("refreshes stale writes, rejects late and disposed completions and requests a new key", () => {
  const idle: ClarificationState = { type: "idle" }
  const initial = transitionClarification(idle, { type: "read", id: "initial" })
  const failed = transitionClarification(initial, {
    type: "failed",
    id: "initial",
    uncertain: true,
    message: "Таймаут",
  })
  const reread = transitionClarification(failed, { type: "retry", id: "reread" })
  expect(transitionClarification(reread, { type: "read-succeeded", id: "initial", snapshot: accepted })).toBe(reread)
  const ready = transitionClarification(reread, { type: "read-succeeded", id: "reread", snapshot: accepted })
  const sending = transitionClarification(ready, { type: "ask", id: "stale-write" })
  const rejected = transitionClarification(sending, {
    type: "failed",
    id: "stale-write",
    uncertain: false,
    message: "Конфликт",
  })
  expect(clarificationView(rejected)).toMatchObject({ enabled: false, retryLabel: "Обновить уточнение" })
  const freshRead = transitionClarification(rejected, { type: "retry", id: "fresh-read" })
  const freshReady = transitionClarification(freshRead, {
    type: "read-succeeded",
    id: "fresh-read",
    snapshot: accepted,
  })
  expect(transitionClarification(freshReady, { type: "ask", id: "new-write" })).toMatchObject({
    type: "sending",
    input: { requestId: "new-write" },
  })
  const disposed = transitionClarification(freshRead, { type: "dispose" })
  expect(transitionClarification(disposed, { type: "read-succeeded", id: "fresh-read", snapshot: accepted })).toBe(
    disposed,
  )
})
