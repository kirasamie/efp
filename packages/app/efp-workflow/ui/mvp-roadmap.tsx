import { For, Show, createMemo } from "solid-js"
import { mvpProgress, type MvpTask } from "../model/mvp-roadmap"
import "./mvp-roadmap.css"

const statusLabel: Record<MvpTask["status"], string> = {
  done: "Готово",
  "in-progress": "В работе",
  blocked: "Заблокировано",
  planned: "Запланировано",
}

/** Displays project task states and links to their recorded verification. */
function TaskList(props: { tasks: readonly MvpTask[] }) {
  return (
    <ul class="mvp-task-list" role="list">
      <For each={props.tasks}>
        {(task) => (
          <li class="mvp-task" data-status={task.status}>
            <span class="mvp-task-marker" aria-hidden="true" />
            <div class="mvp-task-copy">
              <strong>{task.title}</strong>
              <Show when={task.detail}>
                <p>{task.detail}</p>
              </Show>
            </div>
            <span class="mvp-task-status">{statusLabel[task.status]}</span>
            <Show when={task.evidence}>
              {(href) => (
                <a class="mvp-evidence" href={href()} aria-label={`Проверка задачи «${task.title}» на GitHub`}>
                  Проверка ↗
                </a>
              )}
            </Show>
          </li>
        )}
      </For>
    </ul>
  )
}

/** Shows the verified progress of the local MVP and lists subsequent work separately. */
export function MvpRoadmap(props: { tasks: readonly MvpTask[] }) {
  const progress = createMemo(() => mvpProgress(props.tasks))
  const mvp = createMemo(() => props.tasks.filter((task) => task.scope === "mvp"))
  const later = createMemo(() => props.tasks.filter((task) => task.scope === "later"))

  return (
    <div class="mvp-roadmap">
      <header class="overview">
        <h1>Дорожная карта MVP</h1>
      </header>
      <Show when={progress().total > 0}>
        <section class="mvp-summary" aria-labelledby="mvp-progress-title">
          <div class="mvp-summary-heading">
            <div>
              <h2 id="mvp-progress-title">Готовность локального MVP</h2>
              <p>
                Выполнено {progress().done} из {progress().total}
              </p>
            </div>
            <strong class="mvp-summary-value" aria-hidden="true">
              {progress().percent}%
            </strong>
          </div>
          <progress
            class="mvp-progress"
            max={100}
            value={progress().percent}
            aria-labelledby="mvp-progress-title"
            aria-valuetext={`Выполнено ${progress().done} из ${progress().total}`}
          />
        </section>
      </Show>
      <section class="mvp-task-section" aria-labelledby="mvp-tasks-title">
        <h2 id="mvp-tasks-title">Задачи MVP</h2>
        <Show when={mvp().length > 0} fallback={<p class="empty">Задачи MVP пока не добавлены.</p>}>
          <TaskList tasks={mvp()} />
        </Show>
      </section>
      <Show when={later().length > 0}>
        <section class="mvp-task-section" aria-labelledby="mvp-later-title">
          <h2 id="mvp-later-title">После MVP</h2>
          <TaskList tasks={later()} />
        </section>
      </Show>
    </div>
  )
}
