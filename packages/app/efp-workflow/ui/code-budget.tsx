import type { WorkflowCodeBudget } from "@opencode/schema/efp-workflow-budget"
import { For, Show } from "solid-js"

const roles = { decision: "Анализ", developer: "Разработка", reviewer: "Общее ревью", audit: "Итоговое ревью" }
const choices = { manual: "Выбрано вручную", auto: "Назначение Auto", connection: "Модель подключения", fallback: "Резерв того же класса" }

/** Give only actionable, local explanations for a rejected or interrupted budget grant. */
export function budgetFailure(code?: string) {
  switch (code) {
    case "budget-profile": return "Профиль или тарифы изменились. Проверь настройки сервера и исходную версию профиля."
    case "budget-unavailable": return "Лимит задачи недоступен. Обнови состояние и проверь профиль сервера."
    case "budget-history": return "Не удалось подтвердить предыдущий расход в той же валюте и с тем же лимитом. Новые запросы заблокированы."
    case "budget-busy": return "Другая попытка этой задачи уже использует резерв. Проверь её состояние."
    case "budget-pricing": return "Для одной из моделей не подтверждены доступность, размер контекста, предел ответа или тариф в валюте задачи. Выбери другую модель или проверь профиль."
    case "budget-context": return "Запрос не укладывается в разрешённый контекст или план. Уменьши объём файлов."
    case "budget-exhausted": return "На всю цепочку не хватает доступного остатка. Выбери менее дорогие модели или сократи список файлов."
    case "budget-unknown": return "Списание не удалось сверить. Последний резерв сохранён, дальнейшие запросы заблокированы."
    case "budget-overrun": return "Провайдер сообщил расход выше подтверждённого предела. Цепочка остановлена. Проверь тарифы и списание."
  }
}

/** Render the one task ledger, keeping the provider bill distinct from charges calculated at the configured rate. */
export function CodeBudget(props: { budget: WorkflowCodeBudget; preview?: boolean }) {
  const amount = (micros: number) => (micros / 1_000_000).toFixed(6).replace(/\.?0+$/, "") + " " + props.budget.currency
  const budget = () => props.budget
  const models = () => Array.from(new Set(budget().requests.map(({ providerId, modelId }) => providerId + " / " + modelId)))

  return (
    <section class="code-sessions" aria-label="Лимит задачи" aria-live="polite">
      <h4>Лимит задачи · {amount(budget().limitMicros)}</h4>
      <Show when={!props.preview}><p>Баланс на момент этой попытки с учётом предыдущих попыток задачи.</p></Show>
      <Show when={props.preview}>
        <p>До <strong>{amount(budget().estimateMicros)}</strong> за всю цепочку. Итоговое ревью включено и запускается отдельно.</p>
        <p>Модели · <code>{models().join(", ")}</code></p>
      </Show>
      <dl>
        <dt>По данным API</dt>
        <dd>{budget().measuredRequests ? amount(budget().measuredMicros) : "Нет данных"}</dd>
        <Show when={budget().calculatedRequests}>
          <dt>По токенам и тарифу</dt>
          <dd>{amount(budget().calculatedMicros)}</dd>
        </Show>
        <dt>В резерве</dt><dd>{amount(budget().reservedMicros)}</dd>
        <dt>Доступно</dt><dd>{amount(budget().remainingMicros)}</dd>
      </dl>
      <Show when={budget().uncertain}><p>Последний запрос ещё не сверён. Его предельная стоимость остаётся в резерве.</p></Show>
      <Show when={budget().requests.length}>
        <details>
          <summary>{props.preview ? "Расчёт по запросам" : "Запросы в резерве"} · {budget().requests.length}</summary>
          <Show when={props.preview}>
            <p>Верхняя граница учитывает полный контекст модели на входе и предел ответа каждого шага. После распределения файлов сервер освободит резерв ненужных исполнителей.</p>
          </Show>
          <ol>
            <For each={budget().requests}>{(request) => (
              <li>
                <strong>{roles[request.role]} · {amount(request.ceilingMicros)}</strong>
                <div>{choices[request.choice]} · <code>{request.providerId} / {request.modelId}</code></div>
                <div>Вход до {request.contextTokens}, выход до {request.outputTokens} токенов.</div>
                <div>За миллион токенов · вход {request.pricing.inputPerMillion}, выход {request.pricing.outputPerMillion} {request.pricing.currency}.</div>
              </li>
            )}</For>
          </ol>
        </details>
      </Show>
    </section>
  )
}
