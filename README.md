# Reviewer

This Mac checks open, non-draft PRs in repositories owned by `smirea` and `smirea-ai` every minute. It uses those accounts' existing GitHub CLI logins and the local T3 Code server. New repos need no setup.

Owners, members and collaborators enroll their PRs automatically. A comment, review or inline reply from any of them mentioning `@smirea` or `@smirea-ai` enrolls another author's PR. Pushes and human follow-ups trigger another review. Reviewer adds 👀 to the PR when starting and to each new human comment, including reviews and inline replies. Reviewer ignores its own output and bots. It posts a GitHub **COMMENT** review with a one-line verdict, model and effort. Findings go inline. Only direct questions in new comments get an answer. Test logs and work summaries stay out of the review. It never approves, blocks or merges.

Reviews post as `smirea-ai`. If GitHub returns 404 because that login cannot see a private `smirea` repository, Reviewer posts as `smirea` with the same model label.

Edit [reviewers.ts](reviewers.ts) to change the shared prompt or add reviewers with individual prompts and model options. Each reviewer runs in the **reviewer** group. Follow-ups on the same commit can reuse the previous thread. The default is Gemini 4 Neon at high effort. T3 reads GitHub's PR description, human discussion and file patches.

T3 creates a temporary detached worktree at the exact PR head using the Mac’s fast checkout setting. Reviewer uses a matching clone in `~/code` when available. Otherwise it caches Git objects under `~/Library/Caches/reviewer`. Reviewers can inspect the entire repository and run local tests if useful. When a turn ends, Reviewer settles the T3 thread and removes the worktree and temporary inputs. A newer turn keeps the thread active. Settled reviews remain searchable. The review prompt requests read-only behavior and the T3 project determines actual tool permissions.

## Running locally

Use Bun, both GitHub CLI logins, and a running T3 Code with thread groups enabled and this folder added as a project.

- `bun install` installs the development tools.
- `bun run scan` lists eligibility without starting reviews.
- `bun run preview https://github.com/smirea/REPO/pull/123` runs the configured reviewers and prints the GitHub payload without posting.
- `bun run service install` installs and starts the login agent on this Mac. This includes existing eligible PRs.
- `bun run service status` shows launchd status. See `~/Library/Logs/reviewer.log` for deliveries and errors.
- `bun run service remove` unloads the login agent.

The agent launches from this checkout. Settings reload on its next launch. Reviews are pinned to a commit and discussion, with a hidden receipt on GitHub for deduplication. The ignored `.cache` directory holds temporary review inputs, scan state and undelivered drafts. A later scan retries failures.
