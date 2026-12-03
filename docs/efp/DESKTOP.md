# Локальный запуск EFP Desktop на Windows

Команды выполняются из корня форка. Нужны Node.js 22.12 или новее, нативный Bun из `packageManager` и установленные зависимости. В Git Bash путь EFP на этом ПК выглядит так.

```bash
cd /c/Work/train/elbrus/efp/opencode
bun install --frozen-lockfile
npm run dev:efp:desktop
```

Команда открывает Desktop из исходников и запускает его локальный сервер. Профиль разработки сохраняется в `.local/desktop` рабочего каталога EFP. Для теста с чистым профилем задай абсолютный путь в `OPENCODE_DESKTOP_TEST_ROOT`.

## Сборка и запуск .exe

```bash
npm run build:efp:desktop
./dist/desktop/app/EFP.exe
```

Сборка поддерживает нативные Windows x64 и ARM64. Она компилирует CLI текущего checkout и упаковывает его вместе с Desktop. Первый запуск сборки может загрузить Electron. Для запуска сохраняй всю папку `dist/desktop/app` рядом с `EFP.exe`.

Это локальная сборка без подписи. Windows может запросить подтверждение запуска. При прямом запуске приложение сохраняет профиль под `%APPDATA%/local.efp.desktop`, а его сервер слушает `127.0.0.1:28901`. Ключ для просмотра интерфейса и открытия папки не нужен.

## Workflow-сервис

Workflow и Desktop запускаются как отдельные процессы. Чтобы открыть Workflow, запусти сервер и веб-клиент в двух терминалах.

```bash
npm run dev:server
npm run dev:workflow
```
