import { decodeEvent, type Command, type Run, type Scenario, type WorkflowEvent } from "./contract"
import { steps, type Step } from "./stages"

type Details = Pick<WorkflowEvent, "type" | "message" | "revision" | "evidence" | "tokens">

const deployed = "97cdf253ca8ccb64419a9ed3901320f5587d9fee"

const stale = "dfb40a70394398c8bc615f153fa6da9d626e9d01"

/** Appends a validated event with the next sequence number and the current attempt. */
function append(run: Run, step: Step, details: Partial<Details> & Pick<Details, "type" | "message">): Run {
  const event = decodeEvent({
    task_id: run.taskId,
    run_id: run.runId,
    sequence: run.events.length + 1,
    stage: step.id,
    attempt_id: `${step.id}:${run.attempt}`,
    revision: run.revision,
    evidence: null,
    tokens: null,
    ...details,
  })

  return { ...run, events: [...run.events, event] }
}

/** Records completion, advances the cursor, and resets the attempt counter. */
function finish(run: Run, step: Step, message: string = step.evidence): Run {
  const next = run.cursor + 1

  return {
    ...append(run, step, { type: "stage.passed", message, evidence: step.evidence, tokens: step.tokens }),
    cursor: next,
    phase: next === steps.length ? "done" : "ready",
    attempt: 1,
  }
}

/** Applies a deterministic scenario transition while enforcing decision and terminal states. */
export function transition(run: Run, command: Command): Run {
  const step = steps[run.cursor]

  if (!step || run.phase === "blocked" || run.phase === "done") return run

  if (run.phase === "stopped") {
    if (command !== "resume") return run

    return {
      ...append(run, step, { type: "run.resumed", message: "Запуск продолжен. Решение всё ещё требуется." }),
      phase: "waiting",
    }
  }

  if (run.phase === "waiting") {
    if (command === "stop") {
      return {
        ...append(run, step, { type: "run.stopped", message: "Сопровождающий остановил запуск до принятия решения." }),
        phase: "stopped",
      }
    }

    if (command !== "approve") return run

    const message =
      step.id === "analysis"
        ? "При недоступном балансе показать «Данные недоступны»."
        : "Сопровождающий одобрил продвижение SHA в main."

    const decision = append(run, step, { type: "decision.recorded", message })

    return finish(decision, step)
  }

  if (command !== "advance") return run

  if (step.id === "approval" || (step.id === "analysis" && run.scenario === "clarify")) {
    return {
      ...append(run, step, {
        type: "decision.requested",
        message:
          step.id === "approval"
            ? "Требуется решение о выпуске в main."
            : "Что показать, если провайдер не раскрывает баланс?",
      }),
      phase: "waiting",
    }
  }

  if (step.id === "review" && run.scenario === "timeout" && run.attempt === 1) {
    return {
      ...append(run, step, {
        type: "stage.timeout",
        message: "Таймаут вызова модели. Разрешён один повтор.",
        tokens: null,
      }),
      attempt: 2,
    }
  }

  if (step.id === "deploy")
    return finish({ ...run, revision: deployed }, step, `Стенд develop сообщает SHA ${deployed.slice(0, 8)}.`)

  if (step.id === "regression" && (run.scenario === "regression" || run.scenario === "stale")) {
    const mismatch = run.scenario === "stale"

    return {
      ...append(run, step, {
        type: "stage.failed",
        message: mismatch
          ? `SHA в отчёте ${stale.slice(0, 8)} отличается от SHA стенда ${deployed.slice(0, 8)}.`
          : "Проверка восстановления завершилась ошибкой.",
        revision: mismatch ? stale : run.revision,
        evidence: mismatch ? "Отчёт привязан к другой ревизии" : "API ✓ · Клиент ✓ · Восстановление ✕",
        tokens: step.tokens,
      }),
      phase: "blocked",
    }
  }

  const message = step.id === "regression" ? "API, клиент и восстановление прошли на SHA стенда." : step.evidence

  return finish(run, step, message)
}

/** Creates a fresh snapshot and replays the requested initial advances. */
export function newRun(runId: string, scenario: Scenario, completed = 0): Run {
  const initial: Run = {
    taskId: "EFP-024",
    runId,
    scenario,
    cursor: 0,
    phase: "ready",
    attempt: 1,
    revision: null,
    events: [],
  }

  return Array.from({ length: completed }).reduce<Run>((run) => transition(run, "advance"), initial)
}
