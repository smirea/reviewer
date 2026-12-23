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

export type Family = "gemini" | "claude" | "gpt" | "other"

// Large PRs get a second reviewer, from the first family here that neither leads the review nor wrote the PR.
export const secondReviewers: { family: Family, reviewer: Reviewer }[] = [
  {
    family: "gpt",
    reviewer: { provider: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "high" } },
  },
  { family: "claude", reviewer: reviewers.opus },
  { family: "gemini", reviewer: reviewers.neon },
]

// Changed lines (additions + deletions) or files (for wide refactors) of source code. Fixtures, assets, docs and generated files don't count.
export const largePr = { lines: 500, files: 40 }
export const defaultReviewer: ReviewerId = "neon"

export const selectorPrompt = `
Choose which reviewer should review this pull request so a different model family than the source implementation reviews it.
- Pick "opus" (Claude Opus 5.5, high effort) when a Gemini model (Gemini, Neon, Carbon, Helium, Hydrogen, Antigravity) wrote the PR.
- Pick "neon" (Gemini 4 Neon, high effort) otherwise: when a non-Gemini model (Claude, Codex/GPT, etc.) wrote it, when it looks human-authored, or when you cannot tell.
- Commits usually tag the model at the end of the subject line like "(by antigravity/gemini-4-neon)", "(by claude-code/claude-opus-5-5)", or "(by codex/gpt-6-3-astra)", or mention it in trailers, the PR description, or comments.
- If multiple models worked on the PR, make a best guess for which one did the most work—and when unsure or split, err toward the first model that wrote the initial commits (e.g., if a Gemini model wrote the first commits, pick "opus"; otherwise pick "neon").
`

export const prompt = `
Review from the big picture down so we never waste time optimizing code that shouldn't exist:

1. Understand intent and context first. Read the PR description (the triggering request and user
   intention), discussion, commits, and the repo's AGENTS.md / surrounding architecture before
   evaluating anything.
2. Start high-level before code details. Ask whether the PR solves the user's actual intention in
   the best, simplest way for this system and repo. Call out unnecessary complexity, code or
   abstractions that shouldn't exist, duplicated UI/logic that should reuse or extend existing
   code, or patches optimizing around a flawed design. Put these architectural and approach
   defects in highLevelFindings (P0/P1/P2). If a whole section shouldn't be there, flag that at
   the high level instead of nitpicking lines inside it.
3. Then review the code details. For the parts that should stay, report actionable defects
   introduced by the change: broken behavior, data loss, security regressions, broken contracts
   and edge cases. Anchor each inline finding to the relevant line in the diff in findings. Skip
   style nits, speculative risks and unrelated issues.
4. Visually verify significant UI changes. Only when the PR introduces a significant UI change
   (a new feature/screen, substantial interactive flow, or major layout/visual change—skip
   trivial copy/style tweaks, non-visual refactors, backend-only PRs, or follow-ups where UI did
   not change): understand what the feature is meant to do for the user, launch the app from the
   worktree (check the repo's AGENTS.md for how to run it), exercise the changed UI across key
   states, save clear PNG screenshots, and inspect every screenshot image yourself to verify
   layout, states, visual polish and UX. Report any visual or UX defects as findings, return the screenshots (path and short caption) in screenshots, and
   clean up any servers, browser tabs or simulators you started. Otherwise leave screenshots empty.

Keep each finding concise and concrete—say when it breaks, what goes wrong, and suggest a fix
when helpful. Use P0 for critical, P1 for high, P2 for medium. Omit low-severity and previously
reported findings. Set approve to true when no new or unresolved earlier findings remain so the
PR is approved; set approve to false when reporting findings or when only answering a question
while earlier findings are still unfixed. Answer only direct, unanswered questions from new human
comments, concisely. A fix announcement needs no reply.
No summaries, praise, progress reports, test logs or lists of files checked.
`
