import { For, createMemo } from "solid-js"
import type { Run } from "../model/contract"
import { acceptanceCriteria, roleActivity } from "../model/run-report"
import { Badge } from "./pipeline"
import { runLabel } from "./run-labels"

/** Shows the acceptance evidence and role outcomes for a particular run. */
export function AgentsReport(props: { run: Run; runs: readonly Run[] }) {
  const roles = createMemo(() => roleActivity(props.run))
  const criteria = () => acceptanceCriteria(props.run)
  const verified = () => props.runs.filter((run) => acceptanceCriteria(run).every((check) => check.passed)).length

  return (
    <section class="report-page" aria-labelledby="agents-title">
      <div class="section-heading">
        <div>
          <h2 id="agents-title">Агенты и результаты</h2>
          <p>Оценка по артефактам и проверкам этого запуска.</p>
        </div>
      </div>
      <div class="report-grid">
        <section class="report-panel" aria-labelledby="acceptance-title">
          <div class="section-heading">
            <h3 id="acceptance-title">Критерии успеха</h3>
            <strong>
              {criteria().filter((check) => check.passed).length} из {criteria().length}
            </strong>
          </div>
          <ul class="criteria">
            <For each={criteria()}>
              {(check) => (
                <li>
                  <span>{check.label}</span>
                  <Badge status={check.passed ? "passed" : "pending"} />
                </li>
              )}
            </For>
          </ul>
          <p class="report-note">
            {runLabel(props.run)}. Подтверждённых выпусков в демо: {verified()} из {props.runs.length} запусков.
          </p>
        </section>
        <section class="report-panel" aria-labelledby="roles-title">
          <div class="section-heading">
            <h3 id="roles-title">Вклад агентов</h3>
            <strong>{roles().length}</strong>
          </div>
          <div class="role-rows">
            <For each={roles()} fallback={<p class="empty">Агентские этапы ещё не выполнялись.</p>}>
              {(role) => (
                <div class="role-row">
                  <div>
                    <strong>{role.step.role}</strong>
                    <small>{role.step.title}</small>
                  </div>
                  <Badge status={role.status} />
                  <div>
                    <strong>{role.attempts}</strong>
                    <small>Попытки</small>
                  </div>
                  <div>
                    <strong>
                      {role.usageIncomplete && role.tokens === 0 ? "—" : role.tokens.toLocaleString("ru-RU")}
                    </strong>
                    <small>{role.usageIncomplete ? "Токены · неполные данные" : "Токены · демо"}</small>
                  </div>
                </div>
              )}
            </For>
          </div>
        </section>
      </div>
    </section>
  )
}
