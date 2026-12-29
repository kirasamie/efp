import type {
  WorkflowRoutingDecision,
  WorkflowRoutingPreview,
  WorkflowRoutingProfile,
} from "@opencode/schema/efp-routing"

type Planned = Extract<WorkflowRoutingDecision, { kind: "planned" }>
type Intent = Planned["intent"]
type Step = Planned["steps"][number]
type AutoSelection = Extract<WorkflowRoutingPreview["selection"], { mode: "auto" }>
type Assignment = WorkflowRoutingProfile["auto"]["standard"][number]
type CatalogItem = WorkflowRoutingProfile["models"][number]

const localGreetings = new Set([
  "hi",
  "hello",
  "hey",
  "hi how are you",
  "hello how are you",
  "good morning",
  "good afternoon",
  "привет",
  "привет как дела",
  "здравствуйте",
  "доброе утро",
  "добрый день",
  "добрый вечер",
])
const salutation = /^(?:hi|hello|hey|привет|здравствуйте|доброе утро|добрый день|добрый вечер)[\s,!.?]+/u
const clauseSeparator =
  /(?:\s*[,;.!?]\s*|\s+(?:и|and)\s+)(?:(?:потом|затем|после этого|then|after that)\s+)?|\s+(?:потом|затем|после этого|then|after that)\s+/u
const publication =
  /^(?:push|git push|deploy|publish|release (?:this|the|a|v\d+)|запуш(?:ь|ить)|пуш(?:ь|нуть)|опубликуй|опубликовать|задепло(?:й|ить)|разверни|развернуть)(?=$|[\s:])/u
const mediaRequest =
  /^(?:сгенерируй|сгенерировать|созда(?:й|ть)|generate|create|make)\s+(?:(?:an?|the|short|короткое|новое|новую|короткий)\s+){0,2}(?:видео|изображение|картинку|аудио|ролик|video|image|audio)(?=$|[\s:])/u
const codeRequest =
  /^(?:исправ(?:ь|ить)|почин(?:и|ить)|добав(?:ь|ить)|реализ(?:уй|овать)|измени(?:ть)?|обнов(?:и|ить)|переименуй|переименовать|перенес(?:и|ти)|удал(?:и|ить)|созда(?:й|ть)|fix|implement|add|update|change|remove|rename|move|create|refactor)\s+\S/u
const researchRequest =
  /^(?:подробно\s+)?(?:исследуй|исследовать|проанализируй|проанализировать|разбер(?:и|ись)|разобрать|разбор|(?:проведи|провести)\s+(?:(?:подробный|глубокий|детальный)\s+)?(?:разбор|анализ|исследование|ресерч)|изуч(?:и|ить)|research|analyze|analyse|investigate|review)\s+\S/u
const questionRequest =
  /^(?:как|что|где|зачем|когда|почему|чем|кто|какой|какая|какие|сколько|объясни|what|how|why|where|when|who|which|explain)\s+\S/u
const bareRequest =
  /^(?:research|investigate|analyze|analyse|review|(?:do|conduct) (?:some |a )?(?:research|analysis)|(?:проведи|сделай) (?:ресерч|исследование|разбор|анализ)|изучи|исследуй|разберись|проанализируй)$/u

/** Detects explicit research requests missing a topic. */
export function isBareResearchRequest(task: string) {
  const normalized = task
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[.!?]+$/u, "")
    .replace(/^(?:please|пожалуйста)[,\s]+/u, "")
    .replace(/[,\s]+(?:please|пожалуйста)$/u, "")
    .trim()
  return bareRequest.test(normalized)
}

const maxCodeRevisions: Record<AutoSelection["effort"], number> = { low: 0, standard: 1, high: 2 }

/** Returns the ordered roles for this intent, with a deterministic test step for every code change. */
function routeRoles(intent: Intent, effort: AutoSelection["effort"]): readonly Step["role"][] {
  if (intent === "question") return ["researcher"]
  if (intent === "research") return effort === "low" ? ["researcher"] : ["decision", "researcher"]
  if (effort === "low") return ["developer", "tests", "reviewer"]
  return ["decision", "developer", "tests", "reviewer"]
}

/** Uses explicit requests and leaves unrecognized wording for clarification. */
function classify(task: string): Intent | undefined {
  if (codeRequest.test(task)) return "code-change"
  if (researchRequest.test(task) || isBareResearchRequest(task)) return "research"
  if (questionRequest.test(task)) return "question"
}

/** Removes courtesy prefixes before intent and publication checks. */
function intentTask(normalized: string) {
  return normalized.replace(salutation, "")
    .replace(/^(?:пожалуйста|можешь|можете|нужно|надо|хочу|please|can you|could you)[, ]+/u, "")
}

/** Keeps a saved answer in the same task while checking both texts against publication and media exclusions. */
export function resolvedCodeTask(original: string, answer?: string) {
  if (!answer) return isWorkflowCodeTask(original) ? original : undefined
  const source = previewWorkflowRouting({ task: original, selection: { mode: "auto", effort: "standard" } })
  if (source.kind !== "needs-input" || source.reason !== "task-ambiguous" || !isWorkflowCodeTask(answer)) return
  const combined = answer + ". " + original
  return isWorkflowCodeTask(combined) ? original + "\n\nУточнение пользователя: " + answer : undefined
}

/** Allows direct code execution only for the same source-edit intent used by preview. */
export function isWorkflowCodeTask(input: string) {
  const task = intentTask(input.trim().toLowerCase().replace(/\s+/gu, " "))
  const clauses = task.split(clauseSeparator)
  return classify(task) === "code-change" && !clauses.some((clause) => publication.test(clause) || mediaRequest.test(clause))
}

/** A batch adds a larger delegation step. Even a single edit needs the final audit. */
export const codeOutputLimits = { decision: 512, batchDecision: 1024, developer: 6_000, reviewer: 512 } as const

/** Only an explicitly authorized, no-more-expensive substitute may replace an unavailable text model before dispatch. */
function fallbackModel(profile: WorkflowRoutingProfile, primary: CatalogItem, assignment: Assignment,
  eligible: (model: CatalogItem) => boolean) {
  const price = primary.pricing
  const context = primary.contextTokens
  const output = primary.maxOutputTokens
  if (!price || !context || !output || primary.roleClasses[assignment.role] !== assignment.modelClass) return
  for (const id of assignment.fallbacks ?? []) {
    const candidate = profile.models.find((m) => m.providerId === primary.providerId && m.modelId === id)
    if (!candidate || !eligible(candidate) || candidate.roleClasses[assignment.role] !== assignment.modelClass ||
        !candidate.pricing || candidate.pricing.currency !== price.currency ||
        !candidate.contextTokens || candidate.contextTokens < context ||
        !candidate.maxOutputTokens || candidate.maxOutputTokens < output ||
        candidate.pricing.outputPerMillion > price.outputPerMillion ||
        candidate.pricing.inputPerMillion * candidate.contextTokens > price.inputPerMillion * context) continue
    return candidate
  }
}

/** Skip only roles already pinned by the server, never a browser-supplied omission. */
export function previewWorkflowRouting(
  input: WorkflowRoutingPreview,
  profile?: WorkflowRoutingProfile,
  pinned: readonly string[] = [],
  manualOnly: ReadonlySet<string> = new Set(),
  batch = false,
): WorkflowRoutingDecision {
  const { selection } = input
  const normalized = input.task.trim().toLowerCase().replace(/\s+/gu, " ")
  const greeting = normalized
    .replace(/[,!.?]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
  const exactGreeting = localGreetings.has(greeting)
  if (exactGreeting && selection.mode === "auto") {
    return {
      kind: "local-reply",
      message: /\p{Script=Cyrillic}/u.test(greeting) ? "Привет! Я на связи. Чем помочь?" : "Hello! How can I help?",
    }
  }

  const task = intentTask(normalized)
  const clauses = task.split(clauseSeparator)
  if (clauses.some((clause) => publication.test(clause))) return { kind: "needs-input", reason: "publication-intent" }
  if (clauses.some((clause) => mediaRequest.test(clause))) return { kind: "blocked", reason: "unsupported-modality" }
  const intent = exactGreeting ? "question" : classify(task)
  if (!intent) return { kind: "needs-input", reason: "task-ambiguous" }
  if (!profile) return { kind: "blocked", reason: "profile-unavailable" }

  const effort = selection.mode === "auto" ? selection.effort : "standard"
  const reasoning = selection.mode === "manual" ? selection.reasoning : undefined
  const steps: Step[] = []
  for (const role of routeRoles(intent, effort)) {
    if (pinned.includes(role)) continue
    if (role === "tests") {
      steps.push({ role, model: null })
      continue
    }

    const assignment = selection.mode === "auto" ? profile.auto[effort].find((item) => item.role === role) : undefined
    const ref = selection.mode === "manual" ? selection.model : assignment?.model
    if (!ref) return { kind: "blocked", reason: "model-unavailable", role }

    const primary = profile.models.find((item) => item.providerId === ref.providerId && item.modelId === ref.modelId)
    // Auto must skip an ineligible candidate before selecting it. The manual path never substitutes.
    const required = intent !== "code-change" || role === "researcher" ? undefined
      : role === "decision" && batch ? codeOutputLimits.batchDecision : codeOutputLimits[role]
    const eligible = (model: CatalogItem) => model.available && (required === undefined ||
      (!manualOnly.has(model.modelId) && (model.maxOutputTokens === undefined || model.maxOutputTokens >= required) &&
       (model.contextTokens === undefined || model.contextTokens > required)))
    const model = primary && assignment && !eligible(primary) ? fallbackModel(profile, primary, assignment, eligible) : primary
    if (!model?.available) return { kind: "blocked", reason: "model-unavailable", role }
    if (assignment && model.roleClasses[role] !== assignment.modelClass) {
      return { kind: "blocked", reason: "model-class-mismatch", role }
    }
    if (reasoning && !model.reasoningEfforts.includes(reasoning)) {
      return { kind: "blocked", reason: "reasoning-unsupported", role }
    }

    const step = { role, model: { providerId: model.providerId, modelId: model.modelId },
      ...(model !== primary && { fallback: true as const }) }
    steps.push(reasoning ? { ...step, reasoning } : step)
  }

  return {
    kind: "planned",
    intent,
    profileVersion: profile.version,
    steps,
    maxRevisions: intent === "code-change" ? maxCodeRevisions[effort] : 0,
  }
}
