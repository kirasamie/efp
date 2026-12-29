import { confirm, isCancel, password, select } from "@clack/prompts"
import { enroll } from "../../core/script/efp/web/oauth-enroll"
import { forgetOwner, localOrigin, saveOwner, savedClients } from "../../core/script/efp/web/oauth-store"

async function setup() {
  if (process.platform !== "win32") throw new Error()
  const current = await savedClients(new URL(localOrigin))
  const overridden = (id) => process.env["EFP_" + id.toUpperCase() + "_OVERRIDE"] === "1"
  const status = (id) =>
    overridden(id)
      ? "заданы переменные окружения, локальная привязка отключена"
      : current[id]
        ? "привязан"
        : "не настроен"
  console.info("EFP · GitHub — " + status("github") + ", Google — " + status("google"))
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === "--status") return
  if (args.length || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      "Запустите npm run setup:efp:oauth в интерактивном терминале Windows. Секреты вводятся только в скрытое поле.",
    )
    process.exitCode = 1
    return
  }
  for (;;) {
    const id = await select({
      message: "Подключить или изменить вход владельца",
      options: [
        { value: "github", label: "GitHub" },
        { value: "google", label: "Google" },
        { value: "exit", label: "Завершить" },
      ],
    })
    if (isCancel(id) || id === "exit") return
    if (overridden(id)) {
      console.error(
        "Сначала уберите переменные EFP_" +
          id.toUpperCase() +
          "_CLIENT_ID, CLIENT_SECRET и OWNER_ID из среды запуска и перезапустите мастер.",
      )
      continue
    }
    if (current[id]) {
      const action = await select({
        message: "Вход уже настроен. Изменения вступят в силу после перезапуска EFP.",
        options: [
          { value: "back", label: "Назад" },
          { value: "change", label: "Привязать заново" },
          { value: "remove", label: "Удалить локальную привязку" },
        ],
      })
      if (isCancel(action) || action === "back") continue
      if (action === "remove") {
        if ((await confirm({ message: "Удалить локальную запись " + id + "?", initialValue: false })) === true) {
          await forgetOwner(id)
          delete current[id]
          console.info("Привязка удалена. При необходимости отзовите доступ у провайдера.")
        }
        continue
      }
    }
    console.info("Остановите EFP Web на порту 4319. Проверьте адрес возврата в настройках приложения:")
    console.info(localOrigin + "/efp/oauth/" + id + "/callback")
    const client = await password({ message: "Client ID", mask: "*" })
    if (isCancel(client)) return
    const secret = await password({ message: "Client Secret", mask: "*" })
    if (isCancel(secret)) return
    const session = enroll(id, client.trim(), secret.trim())
    try {
      console.info("Откройте ссылку в обычном браузере на этом компьютере в течение 5 минут и выберите свой аккаунт:")
      console.info(session.link)
      const owner = await session.verified
      const value = await password({
        message: "Для привязки введите 8 цифр из браузера",
        mask: "*",
        signal: session.signal,
      })
      if (session.signal.aborted) throw new Error("Expired")
      if (isCancel(value)) return
      if (!session.confirm(value.trim())) {
        console.error("Код не совпал. Привязка не изменена.")
        continue
      }
      const entry = { client: client.trim(), secret: secret.trim(), owner }
      await saveOwner(id, entry)
      current[id] = entry
      console.info("Готово. Перезапустите EFP и проверьте вход через " + id + ".")
    } finally {
      await session.close()
    }
  }
}

setup().catch((error) => {
  console.error(
    error?.code === "EADDRINUSE"
      ? "Порт 4319 занят. Остановите EFP Web и повторите настройку."
      : "Не удалось настроить вход. Проверьте данные приложения, адрес возврата, доступ в сеть и диспетчер учётных данных Windows.",
  )
  process.exitCode = 1
})
