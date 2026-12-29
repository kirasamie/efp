import { WorkflowDeliveryRunId } from "@opencode/schema/efp-github"
import { Effect, Schema } from "effect"
import { rollbackComposeClient } from "./compose-feed"
import { syncWeb } from "./delivery"
import { githubDelivery } from "./github-delivery"
import { rollbackRelease } from "./release"

const messages = {
  workflow: "Запустите локальный Workflow. Сверьте ID принятой задачи, репозиторий, сохранённый PR и успешную проверку его SHA.",
  merge: "Для этого PR не подтверждено слияние в develop после успешной проверки.",
  lineage: "В истории текущего main не подтверждены коммит задачи и коммит слияния в develop.",
  source: "Проверьте gh auth status и доступ к завершённому успешному запуску main и его артефактам.",
  changed: "Ревизия main или данные запуска изменились. Сначала проверьте новую поставку.",
  archive: "Не удалось подтвердить размер, SHA-256, распаковку или состав клиента.",
  security: "Нет успешной проверки зависимостей и инвентаризации для этой ревизии.",
  switch: "Не удалось переключить версию. Проверьте current.json, права, свободное место и блокировку .switch.",
  storage: "Не удалось создать временную папку в каталоге поставки Web.",
}

async function main(input: string[]) {
  const compose = input.at(-1) === "--compose"
  const args = compose ? input.slice(0, -1) : input
  if (args.length === 1 && args[0] === "rollback") {
    const outcome = await (compose ? rollbackComposeClient() : rollbackRelease()).catch(() => undefined)
    if (!outcome) {
      console.error("Не удалось подтвердить предыдущую сборку Web или получить блокировку переключения.")
      return 1
    }
    console.info(JSON.stringify({ status: compose ? "rollback-staged" : "rolled-back", ...outcome }))
    if (outcome.retainedLock) console.warn("Откат выполнен. Проверьте оставшуюся блокировку .switch.")
    return 0
  }
  const [mode, flag, repo] = args
  const workflow = args[3] === "--workflow"
  const runId = args[4]
  const port = process.env.EFP_WORKFLOW_PORT ?? (compose ? "4176" : "4318")
  const rest = args.slice(workflow ? 5 : 3)
  const [apply, revision] = rest
  if (mode !== "sync" || flag !== "--repo" || !repo ||
    (workflow && (!Schema.is(WorkflowDeliveryRunId)(runId) || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) ||
    !(rest.length === 0 || (rest.length === 2 && apply === "--apply" && /^(?:main|[a-f0-9]{40})$/.test(revision)))) {
    console.error("npm run sync:efp:web -- --repo OWNER/REPO [--workflow RUN_ID] [--apply <SHA|main>] [--compose]")
    console.error("npm run rollback:efp:web -- [--compose]")
    return 1
  }
  const run = syncWeb(revision, compose).pipe(
    Effect.provide(githubDelivery(repo, workflow ? { runId, port: Number(port) } : undefined)),
    Effect.match({
      onFailure: error => {
        console.error(messages[error.reason])
        return 1
      },
      onSuccess: result => {
        console.info(JSON.stringify(result))
        if ("retainedLock" in result) console.warn("Проверьте оставшуюся блокировку .switch.")
        if ("retainedArchive" in result) console.warn("В канале Compose остался старый архив. Проверьте его вручную.")
        if (result.retainedScratch) console.warn("В каталоге Web остались временные файлы поставки.")
        return result.status === "blocked" ? 2 : 0
      },
    }),
  )
  return Effect.runPromise(run)
}

process.exitCode = await main(process.argv.slice(2)).catch(() => {
  console.error("Проверьте имя репозитория и доступ к локальному каталогу Web.")
  return 1
})
