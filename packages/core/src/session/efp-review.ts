// An explicit task prefix selects the review role. Incidental mentions and generic "check" requests do not.
const review =
  /^(?:(?:проведи(?:те)?|сделай(?:те)?) (?:(?:полное|полный|строгое|строгий|подробное|глубокое|детальное|независимое) ){0,3})?(?:код[ -]?)?ревью(?=$|[\s:,.!?])|^(?:по|от)ревьюй(?:те)?(?=$|[\s:,.!?])/u
const codeReview =
  /^(?:(?:do|perform|conduct|run) (?:a )?(?:(?:full|strict|thorough|detailed) ){0,2})?code[ -]review(?=$|[\s:,.!?])/u
const reviewCode =
  /^review (?:(?:the|this|my|our|these|current|latest|staged|pending) ){0,3}(?:code|diff|patch|changes|commit|pr|pull request)(?=$|[\s:,.!?#])/u
const reviewTarget =
  /^review(?:$|:| (?:#\d+|(?:this |the )?(?:file|branch|repository|pull-request)(?=$|[\s:,.!?])|(?:[\w.-]+\/)+[\w.-]+(?=$|[\s:,.!?])))/u

/** Inspect the opening line of the original request, never expanded prompt text or attachment contents. */
export function isEfpReviewRequest(text: string, displayText?: unknown) {
  // Desktop puts quotes before the author's own message, separated by a blank line.
  if (displayText !== undefined && (typeof displayText !== "string" ||
    (!text.startsWith(displayText) && !text.includes("\n\n" + displayText)))) return false
  const source = typeof displayText === "string" ? displayText : text
  const line = source
    .slice(0, 512)
    .trimStart()
    .split(/[\r\n]/u, 1)[0]
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/^(?:пожалуйста|please),? /u, "")
  return [review, codeReview, reviewCode, reviewTarget].some((prefix) => prefix.test(line))
}
