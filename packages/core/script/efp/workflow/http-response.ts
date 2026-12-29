import type { WorkflowFailure } from "@opencode/schema/efp-workflow"
import { Effect } from "effect"

export const localHeaders = { "cache-control": "no-store" }

const failureStatus: Record<WorkflowFailure["code"], number> = {
  "invalid-input": 400,
  "invalid-origin": 403,
  "repo-not-available": 404,
  "run-not-found": 404,
  "head-unborn": 409,
  "git-unavailable": 503,
  "git-timeout": 504,
  "git-failed": 503,
  "revision-changed": 409,
  "request-conflict": 409,
  "sequence-changed": 409,
  "invalid-transition": 409,
  "service-unavailable": 503,
  "provider-unconfigured": 503,
  "provider-in-progress": 409,
  "budget-unavailable": 409,
  "trace-unconfigured": 503,
  "trace-source-unavailable": 503,
  "trace-scope-mismatch": 409,
}

/** Sends a bounded error envelope without exposing storage or subprocess details. */
export function failureResponse(body: WorkflowFailure) {
  return Response.json(body, { status: failureStatus[body.code], headers: localHeaders })
}

/** Limits private reads to same-origin browser clients and explicit loopback CLI requests. */
export function isWorkflowClient(request: Request) {
  const fetchSite = request.headers.get("sec-fetch-site")
  return request.headers.get("x-efp-client") === "workflow" && (fetchSite === null || fetchSite === "same-origin")
}

/** Checks that a mutation request has an application/json body. */
export function isJsonRequest(request: Request) {
  return request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "application/json"
}

/** Parses an untrusted JSON body and maps malformed input to its public error envelope. */
export function readJsonBody(request: Request) {
  return Effect.tryPromise({
    try: (): Promise<unknown> => request.json(),
    catch: () => ({ code: "invalid-input" }) as const,
  })
}
