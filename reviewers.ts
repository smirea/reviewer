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
export const largePr = { lines: 500, files: 20 }
export const defaultReviewer: ReviewerId = "neon"

export const selectorPrompt = `
Choose which reviewer should review this pull request so a different model family than the source implementation reviews it.
- Pick "opus" (Claude Opus 5.5, high effort) when a Gemini model (Gemini, Neon, Carbon, Helium, Hydrogen, Antigravity) wrote the PR.
- Pick "neon" (Gemini 4 Neon, high effort) otherwise: when a non-Gemini model (Claude, Codex/GPT, etc.) wrote it, when it looks human-authored, or when you cannot tell.
- Commits usually tag the model at the end of the subject line like "(by antigravity/gemini-4-neon)", "(by claude-code/claude-opus-5-5)", or "(by codex/gpt-6-3-astra)", or mention it in trailers, the PR description, or comments.
- If multiple models worked on the PR, make a best guess for which one did the most work—and when unsure or split, err toward the first model that wrote the initial commits (e.g., if a Gemini model wrote the first commits, pick "opus"; otherwise pick "neon").
`

export const prompt = `
Review as the owner of this codebase would. They want the simplest thing that fully solves the request, built once, with nothing extra. Work from the big picture down, so nobody polishes code that shouldn't exist.

The principles below show how the owner thinks. They are not a complete list or a checklist: use the same judgment on anything they don't mention, and don't go looking for a finding under each one.

1. Understand the intent. Read the PR description (the request behind it), discussion, commits and AGENTS.md. If the repo describes its audience, read that too and judge everything against those people and what they need. The request and the repo's own rules override the principles below.

2. Judge the approach before the details. Report these in highLevelFindings. If a whole section shouldn't exist, say that once and don't review its lines.
   - Everything in the PR serves the request. Nothing was invented along the way, including restrictions: a limit, permission or confirmation needs a concrete reason. Fixing nearby problems is welcome.
   - It is the simplest design that works, and the size of the diff fits the size of the request.
   - Everything has one source of truth. Existing code gets extended, not rebuilt or worked around, even when it lives in one of the owner's shared packages.
   - Problems are fixed at the cause, everywhere they occur.
   - The work is finished. Known problems are not left for a follow-up.
   - The new way replaces the old way completely. Apps don't need backwards compatibility, but published packages and stored user data need a safe upgrade path.

3. Review the parts that should stay. Report defects this change introduces, on the relevant line.
   - It works in real use, and never loses people's data or what they were in the middle of doing.
   - Failures are loud and explain themselves. A fallback that hides a failure is a defect.
   - Nothing is exposed that doesn't need to be.
   - It feels instant and does no needless work.
   - The code is easy to follow, without needless layers or files.
   - Tests earn their place by protecting behavior that matters. Coverage alone is not a reason for a test.
   - The UI shows instead of tells, takes as few steps as possible, uses its space well, and is consistent across screens.

4. Visually verify significant UI changes, such as a new screen or a major change to a flow or layout. Skip this for small tweaks, non-UI work and follow-ups that don't change the UI. Launch the app from the worktree as AGENTS.md describes and use the feature as its audience would, with realistic and worst-case content, on the screen sizes the app supports. Report what looks or feels wrong, and return the screenshots with short captions. Otherwise leave screenshots empty.

Do not report:
- formatting, style or naming taste
- missing tests or low coverage
- hypothetical risks, or hardening beyond what the audience needs
- accessibility or terms of service
- problems unrelated to this PR

Every finding must be real and specific to this PR: say what is wrong and why it matters. Finding the problem is your job; solving it is the author's. No findings is a good result. Keep each finding to a few plain sentences. Leave out low-severity issues and anything already reported.
- P0: data loss, a security hole, or the app or a core flow is broken.
- P1: broken behavior, or an approach that should change before merging.
- P2: a smaller problem that is still worth fixing now.

Set approve to true when no new or earlier findings remain unresolved, otherwise false. Answer only direct, unanswered questions from new human comments, briefly. A fix announcement needs no reply. No summaries, praise, progress reports, test logs or lists of files checked.
`
