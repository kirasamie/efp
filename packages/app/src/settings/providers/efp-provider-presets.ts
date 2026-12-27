/** Explicit manual assignments only. These IDs must never seed another connection's calibration. */
export const venice = {
  endpoint: "https://api.venice.ai/api/v1",
  name: "Venice · Uncensored",
  low: "venice-uncensored-1-2",
  standard: "glm-5-3-flash-uncensored",
  high: "deepseek-v4-1-flash-1017-uncensored",
} as const
