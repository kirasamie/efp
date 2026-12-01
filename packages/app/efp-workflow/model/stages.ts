/** Ordered stage groups and display metadata for the sample workflow. */
export const lanes = [
  {
    title: "Подготовка",
    steps: [
      {
        id: "intake",
        title: "Постановка задачи",
        role: "Координатор",
        tokens: 0,
        evidence: "Задача EFP-024",
        description: "Область работы — репозиторий EFP. В запросе указан индикатор остатка средств в клиенте.",
      },
      {
        id: "analysis",
        title: "Аналитика",
        role: "Аналитик",
        tokens: 740,
        evidence: "Критерии приёмки",
        description: "Уточняет, где показывать баланс и какое состояние использовать, когда провайдер его скрывает.",
      },
      {
        id: "design",
        title: "Дизайн",
        role: "Дизайнер",
        tokens: 620,
        evidence: "Макет и состояния виджета",
        description:
          "Проектирует виджет и состояния загрузки, недоступности и нулевого баланса. Для задач без изменений UI этот этап можно пропустить.",
      },
    ],
  },
  {
    title: "Реализация",
    steps: [
      {
        id: "build",
        title: "Разработка",
        role: "Разработчик",
        tokens: 2840,
        evidence: "Diff в feature/add_balance_indicator",
        description: "Реализует виджет, используя локальную ветку фичи и согласованные критерии.",
      },
      {
        id: "tests",
        title: "Тестирование",
        role: "Тестировщик",
        tokens: 510,
        evidence: "Проверки виджета и API",
        description: "Проверяет целевые сценарии изменения на ветке фичи до интеграции.",
      },
      {
        id: "review",
        title: "Ревью кода",
        role: "Независимый ревьюер",
        tokens: 1150,
        evidence: "Заключение по diff",
        description:
          "Проверяет обработку ошибок и формат данных. Ревью выполняет роль, которой не поручалась реализация.",
      },
    ],
  },
  {
    title: "Интеграция",
    steps: [
      {
        id: "pr",
        title: "Push и PR в develop",
        role: "GitHub / CI",
        tokens: 0,
        evidence: "PR #24 · feature → develop",
        description:
          "После разрешения на публикацию отправляет ветку, открывает PR и интегрирует изменение после проверок.",
      },
      {
        id: "deploy",
        title: "Стенд develop",
        role: "CI / Docker",
        tokens: 0,
        evidence: "Запись CI о развёрнутой ревизии",
        description: "Разворачивает проверочный экземпляр и читает SHA из окружения.",
      },
      {
        id: "regression",
        title: "Независимая регрессия",
        role: "Агент-тестировщик",
        tokens: 690,
        evidence: "Отчёт · API, клиент, восстановление",
        description:
          "Проверяет развёрнутую ревизию develop. Все три группы должны пройти, с доказательством и совпадающим SHA.",
      },
    ],
  },
  {
    title: "Выпуск",
    steps: [
      {
        id: "approval",
        title: "Решение о выпуске",
        role: "Сопровождающий · HITL",
        tokens: 0,
        evidence: "Решение для проверенного SHA",
        description: "Сопровождающий подтверждает перенос проверенной ревизии в main или останавливает выпуск.",
      },
      {
        id: "release",
        title: "Выпуск в main",
        role: "CI / Docker",
        tokens: 0,
        evidence: "Ревизия main и запись поставки образа",
        description: "Переносит одобренный SHA в main и выполняет поставку Docker-образа для этой ревизии.",
      },
    ],
  },
] as const

export type Step = (typeof lanes)[number]["steps"][number]

/** Linear stage order shared by the simulation cursor and the stage cards. */
export const steps = lanes.flatMap<Step>((lane) => lane.steps)
