export type Reviewer = {
  provider: string
  model: string
  options?: Record<string, string | boolean>
  prompt?: string
}

export const reviewers: Reviewer[] = [
  { provider: "antigravity", model: "gemini-4-neon", options: { thought_level: "high" } },
]

export const prompt = `
Report actionable defects introduced by the change. Prioritize broken behavior, data loss,
security regressions and broken contracts. Skip nits, speculative risks and unrelated issues.
For each finding, explain the trigger, impact and a concrete fix. Anchor it to the most
relevant changed line. Use P0 for critical, P1 for high, P2 for medium. Omit low severity.
Do not repeat findings already raised in the discussion. Address new contributor questions
and explain whether the latest code fixes previously reported problems. Keep the summary
short and specific. State any gaps in coverage. Never claim to have run tests.
`
