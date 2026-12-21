# Reviewer

A local GitHub App webhook server on this Mac exposed at `https://reviewer.stf.lol` via a Cloudflare Tunnel (`reviewer-stf-lol`). It receives PR and discussion webhooks for `smirea` and `smirea-ai` (ignoring all other accounts), runs reviews through the local T3 Code server, and posts structured GitHub **COMMENT** reviews as the GitHub App bot. It also runs a catch-up sync on startup and every 15 minutes so events missed during sleep or restarts are picked up.

Owners, members and collaborators enroll their PRs automatically. A comment, review or inline reply from any of them mentioning `@smirea`, `@smirea-ai` or `@<app-slug>` enrolls another author's PR. Pushes and human follow-ups trigger another review. Reviewer adds 👀 to the PR and to each new human comment, ignores its own output and other bots, and posts a one-line verdict, model and effort, inline findings, and direct answers to new questions. It never approves, blocks or merges.

Edit [reviewers.ts](reviewers.ts) to change the shared prompt or add reviewers with individual prompts, names and model options. The default is Gemini 4 Neon at high effort. Each reviewer runs in T3 Code (grouped under **reviewer** when thread groups are enabled) with a temporary detached worktree at the exact PR commit, reusing a matching clone in `~/code` when available or caching Git objects under `~/Library/Caches/reviewer`. Follow-ups on the same commit reuse the previous thread. When a turn ends, Reviewer settles the thread and cleans up the worktree and temporary packet.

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
