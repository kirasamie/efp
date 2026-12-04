import { Schema } from "effect"
import roadmap from "./mvp-tasks.json"

/** A tracked delivery task and its last verified status in the EFP roadmap. */
export const MvpTask = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  title: Schema.String.check(Schema.isMinLength(1)),
  detail: Schema.String.check(Schema.isMinLength(1)),
  status: Schema.Literals(["done", "in-progress", "blocked", "planned"]),
  scope: Schema.Literals(["mvp", "later"]),
  evidence: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(
        /^https:\/\/github\.com\/[a-z\d][a-z\d-]{0,38}\/(?!\.{1,2}\/)[a-z\d_.-]{1,100}\/(?:pull|actions\/runs)\/[1-9]\d*$/i,
      ),
    ),
  ),
})

export type MvpTask = typeof MvpTask.Type

/** The maintained project checklist bundled with the Workflow web frontend. */
export const mvpTasks = Schema.decodeUnknownSync(Schema.Array(MvpTask))(roadmap)

/** Computes equal-weight completion across local MVP items only. */
export function mvpProgress(tasks: readonly MvpTask[]) {
  const local = tasks.filter((task) => task.scope === "mvp")
  const done = local.filter((task) => task.status === "done").length
  const total = local.length

  return { done, total, percent: total > 0 ? Math.floor((done * 100) / total) : 0 }
}
