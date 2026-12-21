export type Reviewer = {
  name?: string
  provider: string
  model: string
  options?: Record<string, string | boolean>
  prompt?: string
}

export const reviewers: Reviewer[] = [
  { provider: "antigravity", model: "gemini-4-neon", options: { thought_level: "high" } },
]

export const prompt = `
Report actionable defects introduced by the change: broken behavior, data loss,
security regressions and broken contracts. Skip nits, speculative risks and unrelated issues.
Keep each inline finding concise and concrete—say when it breaks, what goes wrong, and
suggest a fix when helpful. Anchor it to the relevant line in the diff. Use P0 for critical,
P1 for high, P2 for medium. Omit low-severity and previously reported findings.
Answer only direct, unanswered questions from new human comments, concisely. A fix
announcement needs no reply.
No summaries, praise, progress reports, test logs or lists of files checked.
`
