import { SessionTransfer } from "@opencode/schema/session-transfer"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "bun:sqlite"
import { Schema } from "effect"
import { sessionBody } from "../scope"

/** Only IDs routable by the gateway can appear in the preview or receipt. */
export const SessionID = Schema.String.check(Schema.isPattern(/^ses_[\w-]{1,128}$/))
const readSession = Schema.decodeUnknownSync(
  Schema.Struct({
    id: SessionID,
    parent: Schema.NullOr(SessionID),
    title: Schema.NullOr(Schema.String),
    created: Schema.Int,
    updated: Schema.Int,
    archived: Schema.NullOr(Schema.Int),
    skip: Schema.NullOr(Schema.Literals(["differentScope", "active", "movedOrForked"])),
  }),
)

/** Decode only data allowed into the textual projection. Never hydrate files or follow URIs. */
const readMessage = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^msg_[\w-]{1,128}$/)),
    type: Schema.Literals([
      "user",
      "assistant",
      "agent-switched",
      "model-switched",
      "location-switched",
      "synthetic",
      "system",
      "skill",
      "shell",
      "compaction",
      "idle",
    ] satisfies SessionMessage.Type[]),
    data: Schema.fromJsonString(
      Schema.Struct({
        time: Schema.Struct({ created: Schema.Int, completed: Schema.optionalKey(Schema.Int) }),
        text: Schema.optionalKey(Schema.String),
        files: Schema.optionalKey(Schema.Array(Schema.Unknown)),
        error: Schema.optionalKey(Schema.Unknown),
        finish: SessionMessage.Assistant.fields.finish,
        agent: Schema.optionalKey(Schema.String),
        model: Schema.optionalKey(Schema.Struct({ providerID: Schema.String, id: Schema.String })),
        content: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              type: Schema.Literals(["text", "reasoning", "tool"]),
              text: Schema.optionalKey(Schema.String),
            }),
          ),
        ),
      }),
    ),
  }),
)

const readPart = Schema.decodeUnknownSync(
  Schema.Struct({
    session_id: SessionID,
    type: Schema.Literals(["text", "reasoning", "tool"]),
    data: Schema.fromJsonString(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
  }),
)

const decode = Schema.decodeUnknownSync(SessionTransfer.Data)
const encode = Schema.encodeSync(SessionTransfer.Data)
export type Transcript = typeof SessionTransfer.Data.Encoded

/** Select one exact project and discard entire subtrees whose ancestry cannot be proven. */
export function history(db: Database, root: string, project: string, existing: Set<string>) {
  const skipped = {
    differentScope: 0,
    active: 0,
    movedOrForked: 0,
    parentUnavailable: 0,
    noDialogue: 0,
    alreadyPresent: 0,
  }
  const omitted = {
    messages: 0,
    incompleteAnswers: 0,
    files: 0,
    tools: 0,
    reasoning: 0,
    messageTypes: new Map<string, number>(),
  }
  const rows = db
    .query(
      "SELECT id, parent_id AS parent, title, time_created AS created, time_updated AS updated, time_archived AS archived, " +
        "CASE WHEN project_id != ? OR workspace_id IS NOT NULL OR coalesce(path,'') != '' THEN 'differentScope' " +
        "WHEN time_suspended IS NOT NULL OR time_compacting IS NOT NULL OR time_busy > coalesce(time_idle,0) " +
        "OR EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id) THEN 'active' " +
        "WHEN fork_session_id IS NOT NULL OR fork_boundary IS NOT NULL OR revert IS NOT NULL " +
        "OR json_type(metadata, '$.\"$opencode_experimental_cwd\"') IS NOT NULL " +
        "OR EXISTS (SELECT 1 FROM session_message WHERE session_id = s.id AND type = 'location-switched') " +
        "THEN 'movedOrForked' END AS skip FROM session_v2 s WHERE directory = ? ORDER BY id",
    )
    .all(project, root.replaceAll("\\", "/"))
    .map((row) => readSession(row))
  const children = new Map<string | null, typeof rows>()
  for (const row of rows) {
    if (row.skip) {
      skipped[row.skip]++
      continue
    }
    if (existing.has(row.id)) {
      skipped.alreadyPresent++
      continue
    }
    const group = children.get(row.parent) ?? []
    group.push(row)
    children.set(row.parent, group)
  }

  const prompts = db.query("SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq")
  const parts = db.query("SELECT session_id, type, data FROM session_part WHERE message_id = ? ORDER BY ordinal")
  const sessions: Transcript[] = []
  const queue = children.get(null) ?? []
  for (const row of queue) {
    const messages = []
    const counts = new Map<string, number>()
    for (const raw of prompts.iterate(row.id)) {
      const { id, type, data } = readMessage(raw)
      const time = { created: data.time.created }
      if (type === "user") {
        omitted.files += data.files?.length ?? 0
        if (data.text?.trim()) {
          messages.push({ id, type, time, text: data.text })
          continue
        }
      }
      if (type === "assistant") {
        const split = parts.all(id).map((part) => {
          const value = readPart(part)
          if (value.session_id !== row.id) throw new Error("Ambiguous part")
          return { type: value.type, text: value.data.text }
        })
        const content = [...split, ...(data.content ?? [])].flatMap((part) => {
          if (part.type !== "text") {
            if (part.type === "tool") omitted.tools++
            if (part.type === "reasoning") omitted.reasoning++
            return []
          }
          if (part.text === undefined) throw new Error("Invalid text")
          return [{ type: part.type, text: part.text }]
        })
        // session.step.failed also sets time.completed. Its partial text must never become a successful reply.
        const incomplete = data.time.completed === undefined || data.error !== undefined || data.finish === "error"
        if (incomplete) omitted.incompleteAnswers++
        if (!incomplete && content.some((part) => part.text.trim())) {
          messages.push({ id, type, time: data.time, agent: data.agent, model: data.model, content })
          continue
        }
      }
      counts.set(type, (counts.get(type) ?? 0) + 1)
    }
    if (!messages.some((message) => message.type === "user")) {
      skipped.noDialogue++
      for (const message of messages) counts.set(message.type, (counts.get(message.type) ?? 0) + 1)
    } else {
      const policy = sessionBody(root, {})
      sessions.push(
        encode(
          decode({
            info: {
              id: row.id,
              ...(row.parent === null ? {} : { parentID: row.parent }),
              ...(row.title === null ? {} : { title: row.title }),
              projectID: project,
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: {
                created: row.created,
                updated: row.updated,
                ...(row.archived === null ? {} : { archived: row.archived }),
              },
              ...policy,
            },
            messages,
          }),
        ),
      )
      queue.push(...(children.get(row.id) ?? []))
    }
    for (const [type, count] of counts) {
      omitted.messages += count
      omitted.messageTypes.set(type, (omitted.messageTypes.get(type) ?? 0) + count)
    }
  }
  skipped.parentUnavailable =
    rows.length -
    queue.length -
    skipped.active -
    skipped.differentScope -
    skipped.movedOrForked -
    skipped.alreadyPresent
  return {
    sessions,
    summary: {
      sessions: sessions.length,
      messages: sessions.reduce((count, item) => count + item.messages.length, 0),
      skipped,
      omitted: { ...omitted, messageTypes: Object.fromEntries(omitted.messageTypes) },
    },
  }
}
