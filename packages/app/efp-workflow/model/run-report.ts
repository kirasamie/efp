import type { Run } from "./contract"
import { steps } from "./stages"

/** Shows what each measured role actually attempted in the selected run. */
export function roleActivity(run: Run) {
  return steps
    .filter((step) => step.tokens > 0)
    .flatMap((step) => {
      const events = run.events.filter(
        (event) =>
          event.stage === step.id &&
          (event.type === "stage.passed" ||
            event.type === "stage.failed" ||
            event.type === "stage.timeout" ||
            event.type === "decision.requested"),
      )

      const latest = events.at(-1)

      if (!latest) return []

      return [
        {
          step,
          status:
            latest.type === "stage.passed"
              ? "passed"
              : latest.type === "stage.failed"
                ? "failed"
                : latest.type === "stage.timeout"
                  ? "retrying"
                  : run.phase === "stopped"
                    ? "stopped"
                    : "waiting",
          attempts: new Set(events.map((event) => event.attempt_id)).size,
          tokens: events.reduce((total, event) => total + (event.tokens ?? 0), 0),
          usageIncomplete: events.some((event) => event.tokens === null),
        },
      ] as const
    })
}

/** Checks the demo evidence linking acceptance and release to the deployed SHA. */
export function acceptanceCriteria(run: Run) {
  const passed = (stage: string) =>
    run.revision !== null &&
    run.events.some(
      (event) =>
        event.stage === stage && event.type === "stage.passed" && event.revision === run.revision && !!event.evidence,
    )

  return [
    {
      label: "Функциональные проверки и независимое ревью",
      passed:
        run.events.some((event) => event.stage === "review" && event.type === "stage.passed") &&
        run.events.some((event) => event.stage === "tests" && event.type === "stage.passed"),
    },
    { label: "Независимая регрессия на SHA стенда", passed: passed("regression") },
    { label: "Одобрение выпуска для того же SHA", passed: passed("approval") },
    { label: "Поставка проверенного SHA", passed: passed("release") },
  ]
}
