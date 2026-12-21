export type Reviewer = {
  name?: string
  provider: string
  model: string
  options?: Record<string, string | boolean>
  prompt?: string
}

export const selector: Reviewer = {
  provider: "antigravity",
  model: "gemini-helium",
  options: { thought_level: "medium" },
}

export const reviewers = {
  neon: {
    provider: "antigravity",
    model: "gemini-4-neon",
    options: { thought_level: "high" },
  },
  opus: {
    provider: "claudeAgent",
    model: "claude-opus-5-5",
    options: { effort: "high" },
  },
} satisfies Record<string, Reviewer>

export type ReviewerId = keyof typeof reviewers
export const defaultReviewer: ReviewerId = "neon"

export const selectorPrompt = `
Choose which reviewer should review this pull request so a different model family than the source implementation reviews it.
- Pick "opus" (Claude Opus 5.5, high effort) when a Gemini model (Gemini, Neon, Carbon, Helium, Hydrogen, Antigravity) wrote the PR.
- Pick "neon" (Gemini 4 Neon, high effort) otherwise: when a non-Gemini model (Claude, Codex/GPT, etc.) wrote it, when it looks human-authored, or when you cannot tell.
- Commits usually tag the model at the end of the subject line like "(by antigravity/gemini-4-neon)", "(by claude-code/claude-opus-5-5)", or "(by codex/gpt-6-3-astra)", or mention it in trailers, the PR description, or comments.
- If multiple models worked on the PR, make a best guess for which one did the most work—and when unsure or split, err toward the first model that wrote the initial commits (e.g., if a Gemini model wrote the first commits, pick "opus"; otherwise pick "neon").
`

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
