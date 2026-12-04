# Локальный запуск EFP

Нужны Node.js 22.12 или новее и версия Bun из `packageManager` в корневом `package.json`. Команды выполняются в Git Bash из корня форка.

```bash
cd /c/Work/train/elbrus/efp/opencode
bun install --frozen-lockfile
```

## А. Сервер Workflow

```bash
EFP_WORKFLOW_REPO="$PWD" npm run dev:server
```

`EFP_WORKFLOW_REPO` задаёт разрешённый локальный Git-репозиторий. При необходимости подставь путь к другому репозиторию. Сервер слушает `127.0.0.1:4318`. Для проверки запусти `curl --fail http://127.0.0.1:4318/health`.

Для проверки публичных PR передай `EFP_WORKFLOW_GITHUB_REPO` в формате `owner/repo`. Если нужны платные AI-функции Workflow, используй локальный игнорируемый файл `.local/provider.env` рядом с каталогом форка. Для самостоятельного клона путь — `.local/provider.env` внутри клона. Нужны `AI_API_PROVIDER`, `AI_API_BASE_URL` и `AI_API_KEY`. Для отдельной кнопки **Проверить API** также задай `AI_MODEL_ID`. Основные страницы Workflow открываются без ключа.

## Б. Клиент

**Desktop (Windows)** запускает собственный локальный сервер OpenCode. Сервер Workflow из пункта А нужен для веб-панели.

```bash
npm run dev:efp:desktop
```

Для локальной сборки и запуска Windows-приложения выполни:

```bash
npm run build:efp:desktop
./dist/desktop/app/EFP.exe
```

Оставь файлы из `dist/desktop/app` рядом с `EFP.exe`. Сборка без подписи Windows. Для просмотра интерфейса ключ не нужен. Для чата открой **Настройки → Провайдеры → AI API**, укажи HTTPS-адрес и ключ, нажми **Применить**. Если для подключения нет подтверждённых назначений Auto, выбери модель через **Настроить вручную**. Встроенный каталог обновляется без вызова моделей.

**Веб-панель Workflow** запускается в отдельном терминале, пока работает сервер из пункта А.

```bash
npm run dev:workflow
```

Открой [панель Workflow](http://127.0.0.1:4176/). Для запуска сервера и клиента на другом порту API передай им одинаковое значение `EFP_WORKFLOW_PORT`.
