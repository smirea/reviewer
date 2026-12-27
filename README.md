# Reviewer

A local GitHub App webhook server on this Mac exposed at `https://reviewer.stf.lol` via a Cloudflare Tunnel (`reviewer-stf-lol`). It receives PR and discussion webhooks for `smirea` and `smirea-ai` (ignoring all other accounts), runs reviews through the local T3 Code server, and posts structured GitHub reviews as the GitHub App bot. It also runs a catch-up sync on startup and every 15 minutes so events missed during sleep or restarts are picked up.

Owners, members and collaborators enroll their PRs automatically. A comment, review or inline reply from any of them mentioning `@smirea`, `@smirea-ai` or `@<app-slug>` enrolls another author's PR. Pushes and human follow-ups trigger another review. Reviewer adds 👀 to the PR and to each new human comment, reports live status via a **Reviewer** Check Run (spinning yellow while running, green checkmark when clean, red X when findings remain), ignores its own output and other bots, requests changes when reporting high-level or inline findings, posts UI verification screenshots for significant UI changes, answers direct questions, and approves the PR when clean, with a one-line verdict on each review principle. It never merges.

Edit [reviewers.ts](reviewers.ts) to change the review prompts (`stage1Prompt` and `stage2Prompt`), selector model/prompt, or candidate reviewers. On a PR's first review, commit tags like `(by claude-code/claude-opus-5-6)` pick a reviewer from another model family. When tags are missing or disagree, Gemini Helium (medium effort) follows `selectorPrompt` against the commit messages, PR description, and comments to choose. The choice is made once and persists in `.cache/state.sqlite` (by default: Claude Opus 5.6 high for GPT/Codex-authored PRs, GPT-6.3 Astra high otherwise, with Gemini 4 Neon as the backup second reviewer for multi-reviews, erring toward the initial commits' author when mixed).

Each PR normally reuses a persistent T3 Code **picker thread** (`<repo> #<number>` on Gemini Helium, grouped under **reviewer**) with a temporary detached worktree at the exact PR commit (set up with `agent-t3-worktree setup` for trusted authors), reusing a matching clone in `~/code` when available or caching Git objects under `~/Library/Caches/reviewer`. If a retry finds the picker still working, it starts a new picker so T3 waits for the new delegates’ results. All review work runs as delegates of that picker thread in two stages:

1. **Stage 1 (approach & scope gate, max 2 blocking rounds):** Reads only the PR intent and diffstat first for a blind gut check before inspecting code, then researches the repo and answers skeptical questions without running tests, launching apps, or posting inline comments. Stage 1 never approves. If it finds P0/P1 approach or scope problems, it posts a high-level report (`REQUEST_CHANGES`, up to 2 rounds; Round 2 is delta-scoped and escalates to `@smirea` on deadlock). Once Stage 1 passes (or after the 2-round cap), it hands straight off to Stage 2 in the same run.
2. **Stage 2 (detailed code review):** Reads the Stage 1 delegate chat via `t3_thread_read`, focuses on line-level defects and visual verification (browser/iOS screenshots for significant UI changes), and posts inline findings or approves with verdicts when clean.

A review starts as soon as a PR changes. Commits and comments that arrive while it runs are sent straight to the reviewers at work, so replies posted right after a push don't cost a second run. If a comment comes too late to reach them, Stage 2's review is still posted and a follow-up reads the comment; a commit that comes too late replaces the review.

Large PRs (at least 500 changed source lines, set by `largePrLines` in [reviewers.ts](reviewers.ts)) get a **multi-review** in Stage 2: the picker thread launches both the lead and a second reviewer from a third model family (`gpt-6.3-astra`, `claude-opus-5-6`, or `gemini-4-neon`) in parallel as delegates, then has the lead reconcile before returning. Fix rounds go to the lead delegate alone. When Stage 2 is ready to approve fixes on a large PR, it runs one final fresh-eyes multi-review delegate pair before posting.

## Running locally

Requires Bun, `env-manager`, `cloudflared`, and a running T3 Code server. App credentials (`GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY_B64`, `GITHUB_WEBHOOK_SECRET`) are managed by `env-manager`.

- `bun install` installs dependencies.
- `bun run service install` registers the project in T3 and installs/reloads both launchd agents (`com.stefan.reviewer` and `com.stefan.reviewer.tunnel`).
- `bun run setup` prints the one-time GitHub App manifest URL (`https://reviewer.stf.lol/setup?token=...`) to create the App, save credentials via `env-manager`, and install it on `smirea` and `smirea-ai`.
- `bun run service status` shows launchd status for both agents. Logs live at `~/Library/Logs/reviewer.log` and `~/Library/Logs/reviewer-tunnel.log`.
- `bun run service remove` unloads and removes both launchd agents.
- `bun run scan` lists open PR eligibility across installed accounts without starting reviews.
- `bun run preview [--stage1] https://github.com/OWNER/REPO/pull/123` runs the configured reviewers (or Stage 1 only with `--stage1`) on any accessible PR and prints the GitHub payload without posting.

Reviews embed a hidden receipt comment on GitHub for deduplication; `.cache` stores catch-up scan state, temporary packets and undelivered drafts.
