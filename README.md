# Reviewer

This Mac checks open, non-draft PRs in repositories owned by `smirea` and `smirea-ai` every minute using those accounts' GitHub CLI logins and the local T3 Code server. New repos need no setup.

Owners, members and collaborators enroll their PRs automatically. A comment, review or inline reply from any of them mentioning `@smirea` or `@smirea-ai` enrolls another author's PR. Pushes and human follow-ups trigger another review. Reviewer adds 👀 to the PR when starting and to each new human comment (including reviews and inline replies), ignores its own output and bots, and posts a GitHub **COMMENT** review with a one-line verdict, model and effort, inline findings, and direct answers to new questions. It never approves, blocks or merges.

Reviews post as `smirea-ai`. If GitHub returns 404 because that login cannot see a private `smirea` repository, Reviewer posts as `smirea` with the same model label.

Edit [reviewers.ts](reviewers.ts) to change the shared prompt or add reviewers with individual prompts, names and model options. The default is Gemini 4 Neon at high effort. Each reviewer runs in T3 Code (grouped under **reviewer** when thread groups are enabled) with a temporary detached worktree at the exact PR commit, reusing a matching clone in `~/code` when available or caching Git objects under `~/Library/Caches/reviewer`. Follow-ups on the same commit reuse the previous thread. When a turn ends, Reviewer settles the thread and cleans up the worktree and temporary packet.

## Running locally

Requires Bun, `gh` logged in as `smirea` and `smirea-ai`, and a running T3 Code server.

- `bun install` installs development dependencies.
- `bun run scan` lists eligibility without starting reviews.
- `bun run preview https://github.com/OWNER/REPO/pull/123` runs the configured reviewers on any accessible PR and prints the GitHub payload without posting.
- `bun run service install` registers the project in T3 if needed and installs/reloads the launchd agent.
- `bun run service status` shows launchd status. See `~/Library/Logs/reviewer.log` for deliveries and errors.
- `bun run service remove` unloads and removes the launchd agent.

The agent launches from this checkout, so edits reload on the next run. Reviews embed a hidden receipt comment on GitHub for deduplication; `.cache` stores scan state, temporary packets and undelivered drafts.
