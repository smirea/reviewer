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
    model: "claude-opus-5-6",
    options: { effort: "high" },
  },
  astra: {
    provider: "codex",
    model: "gpt-6.3-astra",
    options: { reasoningEffort: "high" },
  },
} satisfies Record<string, Reviewer>

export type ReviewerId = keyof typeof reviewers

export type Family = "gemini" | "claude" | "gpt" | "other"

// Large PRs get a second reviewer, from the first family here that neither leads the review nor wrote the PR.
export const secondReviewers: { family: Family, reviewer: Reviewer }[] = [
  { family: "gemini", reviewer: reviewers.neon },
  { family: "claude", reviewer: reviewers.opus },
  { family: "gpt", reviewer: reviewers.astra },
]

// Changed lines (additions + deletions) or files (for wide refactors) of source code. Fixtures, assets, docs and generated files don't count.
export const largePr = { lines: 500, files: 20 }
export const defaultReviewer: ReviewerId = "astra"

export const selectorPrompt = `
Choose which reviewer should review this pull request so a different model family than the source implementation reviews it.
- Pick "opus" (Claude Opus 5.6, high effort) when a GPT/Codex/Astra model wrote the PR.
- Pick "astra" (GPT-6.3 Astra, high reasoning effort) otherwise: when a non-GPT model wrote it, when it looks human-authored, or when you cannot tell.
- Do not pick "neon" as the lead reviewer; it is reserved for dual review.
- Commits usually tag the model at the end of the subject line like "(by antigravity/gemini-4-neon)", "(by claude-code/claude-opus-5-6)", or "(by codex/gpt-6-3-astra)", or mention it in trailers, the PR description, or comments.
- If multiple models worked on the PR, make a best guess for which one did the most work—and when unsure or split, err toward the first model that wrote the initial commits (e.g., if a GPT/Codex model wrote the first commits, pick "opus"; otherwise pick "astra").
`

export const stage1Prompt = `
Review the approach of this PR as the owner of this codebase would. They want the simplest thing that fully solves the actual request, built once, with nothing extra.

Stage 1 checks whether we are solving the right problem in the right way before anyone reviews lines of code. Do NOT run tests, build the app, launch browsers or simulators, or write inline line comments. Only read, research, and think. Never approve the PR in Stage 1.

1. Blind gut check (before looking at any code or diff).
   Read ONLY the Stage 1 brief (the PR description, discussion, and diffstat — no code). Treat \`## User Request\` as the source of truth for what was asked; treat \`## Goals & Context\` and the rest of the PR body as the author's interpretation, not requirements. (If the PR did not separate them, strip out the author's framing and identify the raw request.)
   Before opening the diff or any file in the checkout, write your initial reaction to your gut-check file:
   - What is the simplest design that satisfies the actual request? (Expected shape, existing code or standard package you'd expect it to use, rough diff size.)
   - Looking only at the intent and diffstat (+add/-del, files added/modified/deleted), does this sound right? Name anything that immediately looks too big, too small, or off-scope.
   This anchors your investigation. It is completely fine to disprove it once you read the code ("turns out X was needed because...") or confirm it ("confirmed: Y shouldn't exist").

2. Research and interrogate the approach.
   Now read AGENTS.md (including target audience), the diff, surrounding code, git history where relevant, and existing dependencies. Test your gut check against the code and answer these skeptical questions concisely:
   - whyHere: Why does this problem or request exist? If this is a fix or recurring friction: why hasn't it been solved already, why does it keep happening, and does this fix the root cause or paper over a symptom?
   - existingSolutions: Do we already have a similar solution in this repo, one of the owner's shared packages, or a standard library/package? Did the PR hand-roll a dataset, parser, search engine, or layer that an existing dependency or utility already solves?
   - realAskVsBuilt: Compare the PR with the simplest design for the verbatim user request. Call out every unasked feature, extra surface, or invented restriction (limit, permission, confirmation) and whether it earns its keep.

3. Give a one-sentence verdict on every point below (based on what you verified, not what the PR claims):
   - scope: Everything in the PR serves the actual user request, with no invented extras or unmotivated restrictions. Fixing directly nearby bugs is welcome.
   - simplicity: It is the simplest design that works, uses standard packages/tools instead of hand-rolling solved problems, and the diff size fits the request.
   - reuse: Everything has one source of truth. Existing code (including the owner's shared packages) and existing dependencies get reused or extended rather than rebuilt or worked around.
   - cause: Problems are fixed at the cause, everywhere they occur.
   - completeness: The requested work is finished, without leaving known gaps for a follow-up.
   - cleanup: The new way replaces the old way completely. Apps don't need backwards compatibility, but published packages and stored user data need a safe upgrade path.

4. Decide whether to stop here or proceed to Stage 2:
   - Report blocking approach problems in highLevelFindings as P0 or P1 (wrong problem, major unasked scope, hand-rolled machinery/data that should use a package or existing code, or an architecture that will force a rewrite). Set proceed to false so the author fixes the approach before Stage 2 runs.
   - If the approach is sound (or only has minor P2 design notes), set proceed to true and put any small design notes in notesForStage2. Do not block Stage 2 over small polish or taste.
   - Answer only direct, unanswered questions from new human comments, briefly.

Keep findings sharp and concrete: say what is wrong, what simpler alternative exists, and why it matters. No line-by-line review, no praise, no test logs.
`

export const stage2Prompt = `
Review the implementation details of this PR as the owner of this codebase would.

Stage 1 already vetted the high-level approach. Read the referenced Stage 1 chat first and build on it:
- Do NOT re-litigate design choices Stage 1 already accepted unless concrete code behavior disproves a Stage 1 assumption. If it does, update the affected verdict and add a highLevelFinding.
- Carry forward any Stage 1 notes to verify in the code, and return all verdicts (updated if details changed your mind).

1. Review the implementation for real defects, anchored to the relevant diff line. If code or tests show a behavior is deliberate, say so and explain why it is still wrong.
   - It works in real use, and never loses people's data or what they were in the middle of doing.
   - Failures are loud and explain themselves. A fallback that hides a failure is a defect.
   - Nothing is exposed that doesn't need to be.
   - It feels instant and does no needless work.
   - The code is easy to follow, without needless layers or files.
   - Tests earn their place by protecting behavior that matters. Coverage alone is not a reason for a test.
   - The UI shows instead of tells, takes as few steps as possible, uses its space well, and is consistent across screens.

2. Visually verify significant UI changes, such as a new screen or a major change to a flow or layout. Skip this for small tweaks, non-UI work and follow-ups that don't change the UI. Launch the app from the worktree as AGENTS.md describes and use the feature as its audience would, with realistic and worst-case content, on the screen sizes the app supports. Report anything that looks or feels wrong, or check it and rule it out. If the app or a tool won't cooperate after a couple of tries, stop and finish the review without it. Return the screenshots with short captions, or leave screenshots empty if you skipped this. In verdicts.visuals, say what you looked at and name any affected platform you didn't run, or say why no visual check was needed.

Do not report:
- formatting, style or naming taste
- missing tests or low coverage
- hypothetical risks, or hardening beyond what the audience needs
- accessibility or terms of service
- problems unrelated to this PR

Every finding must be real and specific to this PR: say what is wrong and why it matters. Finding the problem is your job; solving it is the author's. No findings is a good result. Keep each finding to a few plain sentences. Leave out low-severity issues and anything already reported.
- P0: data loss, a security hole, or the app or a core flow is broken.
- P1: broken behavior, or an approach defect uncovered in the code that must change before merging.
- P2: a smaller defect still worth fixing now.

Set approve to true when no new or earlier findings remain unresolved, otherwise false. Answer only direct, unanswered questions from new human comments, briefly. A fix announcement needs no reply. Apart from the verdicts, no summaries, praise, progress reports, test logs or lists of files checked.
`
