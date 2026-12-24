# Reviewer

A local GitHub App webhook server on this Mac exposed at `https://reviewer.stf.lol` via a Cloudflare Tunnel (`reviewer-stf-lol`). It receives PR and discussion webhooks for `smirea` and `smirea-ai` (ignoring all other accounts), runs reviews through the local T3 Code server, and posts structured GitHub reviews as the GitHub App bot. It also runs a catch-up sync on startup and every 15 minutes so events missed during sleep or restarts are picked up.

Owners, members and collaborators enroll their PRs automatically. A comment, review or inline reply from any of them mentioning `@smirea`, `@smirea-ai` or `@<app-slug>` enrolls another author's PR. Pushes and human follow-ups trigger another review. Reviewer adds 👀 to the PR and to each new human comment, reports live status via a **Reviewer** Check Run (spinning yellow while running, green checkmark when clean, red X when findings remain), ignores its own output and other bots, requests changes when reporting high-level or inline findings, posts UI verification screenshots for significant UI changes, answers direct questions, and approves the PR when clean, with a one-line verdict on each review principle. It never merges.

Edit [reviewers.ts](reviewers.ts) to change the review prompt, selector model/prompt, or candidate reviewers. On a PR's first review, commit tags like `(by claude-code/claude-opus-5-6)` pick a reviewer from another model family. When tags are missing or disagree, Gemini Helium (medium effort) follows `selectorPrompt` against the commit messages, PR description, and comments to choose. The choice is made once and persists in `.cache/state.sqlite` (by default: Claude Opus 5.6 high for Gemini-authored PRs, Gemini 4 Neon high otherwise, erring toward the initial commits' author when mixed). Each PR uses one persistent T3 Code thread (grouped under **reviewer** when thread groups are enabled) with a temporary detached worktree at the exact PR commit (set up with `agent-t3-worktree setup` for trusted authors), reusing a matching clone in `~/code` when available or caching Git objects under `~/Library/Caches/reviewer`. New commits and human comments continue that same PR thread—and when a review is already in flight, Reviewer updates the worktree/packet and steers the active T3 turn live instead of discarding it. When a turn ends, Reviewer settles the thread and cleans up the worktree and temporary packet.

Large PRs (at least 500 changed source lines or 20 source files, set by `largePr` in [reviewers.ts](reviewers.ts)) get a **multi-review**. The lead starts a second reviewer from a third model family with T3's `delegate_task`, both review independently, and the lead compares the results before posting. The review header names both models and every finding says who found it. Fix rounds after that go to the lead alone. When the lead is ready to approve those fixes, the PR gets one more multi-review in its own thread. Both models review the whole PR without seeing the earlier discussion, and the lead reads it only at the end to drop findings already settled there. This happens once per PR, and its result is the review that gets posted.

## Running locally

Requires Bun, `env-manager`, `cloudflared`, and a running T3 Code server. App credentials (`GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY_B64`, `GITHUB_WEBHOOK_SECRET`) are managed by `env-manager`.

- `bun install` installs dependencies.
- `bun run service install` registers the project in T3 and installs/reloads both launchd agents (`com.stefan.reviewer` and `com.stefan.reviewer.tunnel`).
- `bun run setup` prints the one-time GitHub App manifest URL (`https://reviewer.stf.lol/setup?token=...`) to create the App, save credentials via `env-manager`, and install it on `smirea` and `smirea-ai`.
- `bun run service status` shows launchd status for both agents. Logs live at `~/Library/Logs/reviewer.log` and `~/Library/Logs/reviewer-tunnel.log`.
- `bun run service remove` unloads and removes both launchd agents.
- `bun run scan` lists open PR eligibility across installed accounts without starting reviews.
- `bun run preview https://github.com/OWNER/REPO/pull/123` runs the configured reviewers on any accessible PR and prints the GitHub payload without posting.

Reviews embed a hidden receipt comment on GitHub for deduplication; `.cache` stores catch-up scan state, temporary packets and undelivered drafts.
