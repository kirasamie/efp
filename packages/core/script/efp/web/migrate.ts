import { DateTime, Effect, Schema } from "effect"
import { mkdirSync, readdirSync, realpathSync, rmSync, rmdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"
import { Staging, staging } from "./migration/stage"
import { archive, Blocked, desktop, digest, open, profiles, requireSafe } from "./migration/storage"
import { commit, preview, rollback } from "./migration/transaction"

const usage = [
  "node script/efp/dev.mjs web-migrate --project PATH [--apply PLAN | --rollback RECEIPT]",
  "Прямой запуск не создаёт журналы npm. Путь и коды видны в аргументах процессов.",
  "npm --silent run migrate:efp:profile -- --project PATH ограничивает вывод в терминал, но npm может записать аргументы в журнал.",
].join("\n")
const planID = Schema.is(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)))
const receiptID = Schema.is(Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}-[a-f0-9]{64}$/)))

/** Require one unambiguous project and at most one explicit write operation. */
function options() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      project: { type: "string", multiple: true },
      apply: { type: "string", multiple: true },
      rollback: { type: "string", multiple: true },
    },
  })
  requireSafe(
    values.project?.length === 1 &&
      (values.apply?.length ?? 0) + (values.rollback?.length ?? 0) <= 1 &&
      (!values.apply || planID(values.apply[0])) &&
      (!values.rollback || receiptID(values.rollback[0])),
    usage,
  )
  return { directory: values.project[0], apply: values.apply?.[0], rollback: values.rollback?.[0] }
}

/** Discard exception text from SQLite and the filesystem before returning a CLI error. */
function attempt<T>(work: () => T, message: string) {
  return Effect.try({
    try: work,
    catch: (error) => (error instanceof Blocked ? error : new Blocked({ message })),
  })
}

/** Only clean up a newly allocated staging subdirectory after the private CLI has stopped. */
function cleanup(stage: string) {
  return Effect.sync(() => {
    try {
      if (realpathSync(stage) !== stage) throw new Error()
      rmSync(stage, { recursive: true })
      if (!readdirSync(dirname(stage)).length) rmdirSync(dirname(stage))
    } catch {
      console.error("В приватном каталоге переноса остались временные данные stage.")
    }
  })
}

const program = Effect.gen(function* () {
  const input = yield* attempt(options, usage)
  const profile = yield* attempt(
    () => profiles(input.directory),
    "Проверьте папку. Один раз откройте и закройте общий проект.",
  )
  const receipt = input.rollback
  if (receipt) {
    const sessions = yield* attempt(
      () => rollback(profile, receipt),
      "Проверьте квитанцию, копию и доступ к базе общего проекта.",
    )
    return { action: "rolled-back", sessions }
  }

  const unavailable = "Проверьте обе базы EFP и их версии. Закройте приложения перед переносом."
  const source = yield* attempt(() => desktop(profile), unavailable)
  const reader = yield* Effect.acquireRelease(
    attempt(() => open(source), unavailable),
    (db) => Effect.sync(() => db.close()),
  )
  const plan = yield* attempt(() => preview(profile, source, reader), unavailable)
  if (!input.apply) {
    return {
      action: "preview",
      scope: profile.scope,
      notice:
        "В заголовках и текстах диалогов могут быть секреты. Вложения, команды, служебные сообщения, ключи настроек и права Desktop не переносятся. Счётчики пропусков внутри диалогов относятся только к рассмотренным сессиям.",
      ...plan.summary,
      entries: plan.sessions.map(({ info, messages }) => ({
        ref: digest(info.id).slice(0, 12),
        parent: info.parentID ? digest(info.parentID).slice(0, 12) : null,
        created: DateTime.formatIso(DateTime.makeUnsafe(info.time.created)),
        archived: info.time.archived !== undefined,
        messages: messages.length,
      })),
      plan: plan.ids.length ? plan.id : null,
    }
  }
  if (!plan.ids.length || plan.id !== input.apply) {
    return yield* new Blocked({
      message: "Нет подходящих диалогов или план устарел. Повторите предварительный просмотр.",
    })
  }
  const service = yield* Staging
  const backup = yield* attempt(() => archive(profile.home), "Не удалось создать приватную папку для копии.")
  const stage = join(backup.directory, "stage")
  yield* attempt(() => mkdirSync(stage, { mode: 0o700 }), "Не удалось создать временную папку.")
  const id = yield* service
    .prepare({ root: profile.root, home: stage, sessions: plan.sessions })
    .pipe(
      Effect.andThen(
        attempt(
          () => commit(profile, plan, backup.directory, backup.key),
          "Не удалось подтвердить запись. Проверьте квитанцию и повторите просмотр перед дальнейшими действиями.",
        ),
      ),
      Effect.ensuring(cleanup(stage)),
    )
  return { action: "applied", sessions: plan.summary.sessions, messages: plan.summary.messages, receipt: id }
})

await program.pipe(
  Effect.scoped,
  Effect.provide(staging),
  Effect.match({
    onSuccess: (value) => console.log(JSON.stringify(value, null, 2)),
    onFailure: (error) => {
      process.exitCode = 1
      console.error(error.message)
    },
  }),
  Effect.runPromise,
)
