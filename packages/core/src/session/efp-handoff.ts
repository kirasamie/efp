import type { LLMRequest } from "@opencode/ai/effect"
import type { SessionMessage } from "./message.js"
import { requestedRate, selectedRates } from "./efp-rate-evidence.js"
import { namesFile } from "./efp-worker-edit.js"

type Read = { readonly id: string; readonly message: string; readonly text: string }
export type Source = {
  readonly id: string
  readonly file: string
  readonly table?: string
  readonly read?: Read
  readonly brief?: string
}

export type Assignment = { readonly file: string; readonly prompt?: string }

// A named role and a single explicit action are required. Merely mentioning an agent is insufficient.
const delegate =
  /^(?:передай|поручи|делегируй|ask|have|assign|delegate|send|give)\s+[^.!?\n]{0,80}?(?:\bone\b|одн(?:ому|ого|ой))\s+(?:(?:новому|нового|новой|new|fresh)\s+)?(?:(?:суб)?агент\p{L}*\s+)?general\b/iu
const action =
  /(?:^|\s)(?:измен|исправ|добав|замен|реализ|обнов|перепиш|отредакт|edit\b|update\b|fix\b|change\b|replace\b|add\b|implement\b)/iu

// Do not amplify credentials, private context, quoted material or instructions about sharing.
const restricted =
  /[<>"«»@\x60\\]|(?:^|\s)\/|:\/\/|(?:bearer|password|secret|private|confidential|api[_-]?key|token\s*[:=]|(?:do not|don't|never)\s+(?:share|send|forward|tell|disclose|delegate)|(?:не|нельзя)\s+(?:сообщ|переда|перед[а-я]*в|отправ|показыв|разглаш|делегир)|(?:^|[^\p{L}])ключ|парол|секрет|конфиденц|приватн)|\b(?:sk-|vapi_|ghp_|github_pat_)[a-z0-9_-]+|[a-z0-9_-]{32}/iu

/** One explicit handoff, one named target, optionally one read-only numeric table. No inherited context. */
export function source(user: SessionMessage.User, steps: readonly SessionMessage.Info[]): Source | undefined {
  const { text, metadata } = user
  if (
    !text ||
    text.length > 4096 ||
    !/\bgeneral\b/i.test(text) ||
    user.agents?.length ||
    user.files?.length ||
    user.skills?.length ||
    (metadata?.displayText !== undefined && metadata.displayText !== text) ||
    [metadata?.comments, metadata?.attachments].some((v) => v !== undefined && (!Array.isArray(v) || v.length)) ||
    restricted.test(text)
  )
    return
  const files = [...new Set(text.match(/[\w/-]+\.[a-z][\w-]{0,15}\b(?!\s*\()/gi))]
  const table = files.find((path) => /\.csv$/i.test(path))
  const targets = files.filter((path) => path !== table)
  if (targets.length !== 1 || files.some((path) => !namesFile(text, path) || !/^(?:[\w-]+\/)*[\w-]+\.\w+$/.test(path)))
    return
  const file = targets[0]
  if (table && !requestedRate(text)) return
  if (
    table &&
    !text
      .split(table)
      .slice(0, -1)
      .some((prefix) => /(?:^|\s)(?:прочита(?:й|ть)|читай|read)\s+(?:the\s+)?$/iu.test(prefix))
  )
    return
  const brief = instructions(text, file, table)
  if (!brief) return
  const stop = { id: user.id, file }
  if (steps.length > 24) return stop
  let read: Read | undefined
  for (const step of steps) {
    if (step.type !== "assistant" || step.error) return stop
    for (const part of step.content) {
      if (part.type !== "tool") continue
      if (part.executed || part.name !== "read" || part.state.status !== "completed") return stop
      if (part.state.input.path === file) continue
      if (!table || part.state.input.path !== table || read || part.state.metadata?.truncated) return stop
      const [body, ...rest] = part.state.content
      if (rest.length || body?.type !== "text" || body.text.length > 65_536) return stop
      read = { id: part.id, message: step.id, text: body.text }
    }
  }
  return { id: user.id, file, table, read, brief }
}

/** Forward the user's own assignment, not the lead's private context or final-answer instructions. */
function instructions(text: string, file: string, table?: string) {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/u).map((part) => part.trim())
  const commands = sentences.filter((part) => delegate.test(part))
  if (commands.length !== 1 || text.match(/\bgeneral\b/gi)?.length !== 1) return
  const command = commands[0]
  const next = sentences[sentences.indexOf(command) + 1]
  const job = [command]
  if (next && /^(?:он должен|она должна|the (?:worker|agent) (?:must|should)|have them)\s/iu.test(next)) job.push(next)
  if (!job.some((s) => namesFile(s, file) && action.test(s))) return
  // Never silently drop an unclassified condition. Keep ordinary delegation for ambiguous scopes.
  const result: string[] = []
  for (const sentence of sentences) {
    if (!sentence) continue
    if (
      /ведущ|только тебе|only for|for you|\blead\b|код входа|\bpin\b|согласован|подтвержден|approval|consent/iu.test(
        sentence,
      )
    )
      return
    const lead = /^(?:(?:сам |сначала )?проверь|в конце ответь|выведи|verify|finally answer|respond with)\s/iu.test(
      sentence,
    )
    const lookup =
      table &&
      namesFile(sentence, table) &&
      /(?:^|\s)(?:прочитай|читай|read|изменил[аи]?|обновил[аи]?)\s/iu.test(sentence)
    if (lead || lookup) {
      // A lookup or a verification sentence can also contain a constraint on the worker.
      // Never discard mixed instructions along with the lead's part.
      if (
        job.includes(sentence) ||
        /(?:^|[\s,;])(?:не\s+(?!открывая\s)|нельзя\s|только\s|запре|сохрани|обязател|долж|без\s+(?!разметки(?=$|[\s:,.]))|если\s|после\s|до\s|only\s|not\s|never\s|unless\s|until\s|without\s|must\s|preserve\s|keep\s|before\s|after\s|if\s)/iu.test(
          sentence,
        )
      )
        return
      if (action.test(sentence) && !/^я\s+(?:также\s+)?(?:изменил[аи]?|обновил[аи]?)\s/iu.test(sentence)) return
      continue
    }
    if (/[:;]/u.test(sentence) || sentence.length > 512) return
    if (
      job.includes(sentence) ||
      /^(?:только|only|use only)\s+(?:(?:read|edit|subagent|write|patch|и|and)[,.\s]*)+$/iu.test(sentence) ||
      /^(?:не запускай команды|do not run commands|no commands)[.!]?$/iu.test(sentence) ||
      /^(?:попроси (?:его|её) вернуть|ask (?:them|the worker) to return)\s/iu.test(sentence) ||
      (table && rateRequirement(sentence))
    ) {
      result.push(sentence)
      continue
    }
    return
  }
  return result.join("\n")
}

/** Keep complete calculation clauses, including conversion order. Do not synthesize code or rates. */
function rateRequirement(sentence: string) {
  if (
    /(?:^|\s)(?:тариф|ставк|расч[её]т|сумм|токен|формул|округл|rate\b|tariff\b|total\b|tokens?\b|rounding\b|formula\b)\p{L}*/iu.test(
      sentence,
    )
  )
    return true
  const definitions = sentence.match(/(?:^|\s)[a-zA-Z_$][\w$]*\s+(?:[—–-]|is\b|means\b)/gu)
  return (
    (definitions?.length ?? 0) > 1 ||
    /(?:^|\s)[a-zA-Z_$][\w$]*\s+(?:(?:already|уже)\s+)?(?:includes|contains|включает)\s+[a-zA-Z_$][\w$]*(?=$|[,.\s])/iu.test(
      sentence,
    )
  )
}

/** A read is usable only if the corresponding local call and exact result survived context hooks. */
function record(messages: LLMRequest["messages"], read: Read, table: string, text: string) {
  let called = false
  let seen = false
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type !== "tool-call" || part.id !== read.id) continue
        if (
          called ||
          message.id !== read.message ||
          part.name !== "read" ||
          part.providerExecuted ||
          part.namespace ||
          typeof part.input !== "object" ||
          !part.input ||
          !("path" in part.input) ||
          part.input.path !== table
        )
          return
        called = true
      }
    }
    if (message.role !== "tool") continue
    for (const part of message.content) {
      if (part.id !== read.id) continue
      if (
        !called ||
        seen ||
        part.name !== "read" ||
        part.providerExecuted ||
        part.namespace ||
        part.result.type !== "text" ||
        part.result.value !== read.text
      )
        return
      seen = true
    }
  }
  if (seen) return selectedRates(read.text, table, text)
}

/** Rebuild the assignment from the current visible user turn, never from a model's proposed implementation. */
export function bind(input: Source, messages: LLMRequest["messages"], text: string): Assignment {
  const { id, file, table, read } = input
  const from = messages.findLastIndex((message) => message.role === "user")
  const user = messages[from]
  if (
    !input.brief ||
    user?.id !== id ||
    !text ||
    user.content.length !== 1 ||
    user.content[0].type !== "text" ||
    user.content[0].text !== text
  )
    return { file }
  const row = table && read && record(messages.slice(from + 1), read, table, text)
  if (table && !row) return { file }
  const prompt = [
    "Your assigned target is " +
      file +
      ". Follow the quoted constraints. Read before editing and report the result as requested.",
    "The lead handles source lookup, delegation, historical checks and the final reply. Do not delegate or repeat the lead's work.",
    ...(row ? ["Selected data from the lead's current read (header and row only):", row] : []),
    "Verbatim user instructions for this assignment:",
    input.brief,
  ].join("\n")
  return { file, prompt }
}
