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
Write each inline finding in one or two short sentences. Say when it breaks and what goes
wrong. Suggest a fix only if it helps. Anchor it to the relevant changed line. Use P0 for
critical, P1 for high, P2 for medium. Omit low severity and previously reported findings.
Answer only direct, unanswered questions from new human comments. Use the comment ID and
give the answer in one short sentence. A fix announcement needs no reply.
No summaries, praise, progress reports, test or coverage reports, or lists of files checked.
If there is nothing to raise or answer, return two empty arrays.
`
