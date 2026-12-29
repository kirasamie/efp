export function mediaRevertMessage(code: string) {
  switch (code) {
    case "EFP_MEDIA_UNAVAILABLE":
      return "Для отката нужны подтверждённые изменения последнего запроса с ресурсом и пустая очередь сообщений."
    case "EFP_MEDIA_CHANGED":
      return "Версия файла или ресурса изменилась либо файл недоступен. Проверьте проект перед повтором."
    case "EFP_MEDIA_RECOVERY":
      return "Операция завершилась не полностью. Сохраните папки efp-undo- рядом с файлами и проверьте версии перед повтором."
  }
}
