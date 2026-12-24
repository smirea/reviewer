import { mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve, sep } from "node:path"
import { uploadAsset, type Context, type GitHub } from "./github"
import { hasMultiReview, isLargePr, pickSecondReviewer, reviewerLabel, steerMessage, type FilePatch, type Message, type Screenshot, type UploadedScreenshot } from "./review"
import { runReview, steerJoinedRun, steerThread } from "./t3"
import { checkout } from "./checkout"
import type { Reviewer } from "../reviewers"

function formatMessage(m: Message) {
  const location = m.path ? ` on ${m.path}${m.line ? `:${m.line}` : ""}` : ""
  return `### @${m.user?.login ?? "unknown"}${location}\n${m.body!.trim()}`
}

function formatDiscussion({ messages, lastReview, newCommentIds }: Context) {
  const earlier = lastReview ? messages.filter(m => !newCommentIds.has(m.id)) : []
  const fresh = lastReview ? messages.filter(m => newCommentIds.has(m.id)) : messages
  const sections: string[] = []
  if (earlier.length) {
    sections.push("## Earlier discussion (already reviewed)\n\n" + earlier.map(formatMessage).join("\n\n"))
  }
  if (fresh.length) {
    const heading = lastReview ? "## New comments" : "## Discussion"
    sections.push(heading + "\n\n" + fresh.map(formatMessage).join("\n\n"))
  }
  return sections
}

function formatPacket(context: Context, files: FilePatch[], discussion: string[]) {
  const { pr } = context
  const diffNote = files.length < pr.changed_files
    ? ` (showing ${files.length} of ${pr.changed_files} files; inspect remaining files in the checkout)`
    : ` (${files.length} files)`
  return [
    `# ${pr.title}`,
    `${pr.html_url} at ${pr.head.sha}`,
    pr.body?.trim() || "(no description)",
    ...discussion,
    `## Diff${diffNote}\n\n` + files.map(f => `${f.status} ${f.filename}\n${f.patch ?? "(patch omitted by GitHub; inspect in checkout)"}`).join("\n\n"),
  ].join("\n\n")
}

// T3's preview tools save here, so reviewers can return those paths without copying each file.
const browserShots = join(homedir(), ".t3/userdata/browser-artifacts")

async function resolveShotPath(shotsDir: string, rawPath: string): Promise<string | undefined> {
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(shotsDir, rawPath)
  const realFile = await realpath(candidate).catch(() => undefined)
  if (!realFile) return undefined
  for (const dir of [shotsDir, browserShots]) {
    const realDir = await realpath(dir).catch(() => undefined)
    if (realDir && realFile.startsWith(realDir + sep)) return realFile
  }
  return undefined
}

async function uploadScreenshots(
  client: GitHub,
  repo: string,
  repoId: number | undefined,
  shotsDir: string,
  screenshots: Screenshot[],
  preview: boolean,
): Promise<UploadedScreenshot[]> {
  if (!screenshots.length) return []
  const resolved: { file: string, caption: string }[] = []
  for (const shot of screenshots) {
    const file = await resolveShotPath(shotsDir, shot.path)
    if (!file) {
      console.error("Ignoring screenshot outside shotsDir or missing:", shot.path)
      continue
    }
    resolved.push({ file, caption: shot.caption })
  }
  if (!resolved.length) return []
  if (preview) return resolved.map(({ file, caption }) => ({ url: file, caption }))

  const targetRepoId = repoId ?? (await client.request<{ id: number }>(`repos/${repo}`)).id
  const uploaded: UploadedScreenshot[] = []
  for (const { file, caption } of resolved) {
    try {
      const url = await uploadAsset(repo, targetRepoId, file)
      uploaded.push({ url, caption })
    } catch (error) {
      console.error("Failed to upload screenshot", file, error)
    }
  }
  return uploaded
}

export interface ExamineHooks {
  onStart: () => Promise<void>
  onAcknowledge?: (context: Context) => Promise<void>
  onRegisterSteer?: (notify: () => Promise<boolean>) => void
  onSteered?: (context: Context, kind: string) => void
}

export async function examine(
  client: GitHub,
  repo: string,
  context: Context,
  reviewer: Reviewer,
  preview: boolean,
  hooks: ExamineHooks,
  // A full review by two models in a new thread, which sees the earlier discussion only once both are done.
  fresh = false,
) {
  await hooks.onStart()
  let latestContext = context
  let latestFiles = await client.pages<FilePatch>(context.path + "/files")
  const second = (fresh || isLargePr(latestFiles) && !hasMultiReview(context.priorBodies))
    ? pickSecondReviewer(reviewer, await client.commits(repo, context.pr.number))
    : undefined

  const id = crypto.randomUUID()
  const input = join(import.meta.dir, `../.cache/review-${id}.md`)
  const discussionPath = input.replace(/\.md$/, "-discussion.md")
  const shotsDir = join(import.meta.dir, `../.cache/shots-${id}`)
  const title = `${repo} #${context.pr.number} · ${reviewerLabel(reviewer)}${fresh ? " · fresh review" : ""}${preview ? " · preview" : ""}`
  const writePacket = async (context: Context, files: FilePatch[]) => {
    const discussion = formatDiscussion(context)
    if (fresh) await writeFile(discussionPath, discussion.join("\n\n"))
    await writeFile(input, formatPacket(context, files, fresh
      ? ["(This PR was discussed and reviewed before. That is left out on purpose, so you judge it with fresh eyes.)"]
      : discussion))
  }

  try {
    await Promise.all([
      writePacket(latestContext, latestFiles),
      mkdir(shotsDir, { recursive: true, mode: 0o700 }),
    ])
    const tree = await checkout(repo, latestContext.pr, await client.getToken())
    try {
      let threadId: string | undefined
      let running = true
      let pendingNotify = false
      let steerMissed = false
      let updateChain: Promise<unknown> = Promise.resolve()
      const steerMessageIds: string[] = []

      const applyUpdate = async (): Promise<boolean> => {
        if (!running) {
          steerMissed = true
          return false
        }
        const nextContext = await client.load(repo, latestContext.pr.number)
        await hooks.onAcknowledge?.(nextContext)
        if (!nextContext.eligible) return false
        if (nextContext.event === latestContext.event) return true
        if (!threadId) {
          pendingNotify = true
          return true
        }
        const commitChanged = nextContext.pr.head.sha !== latestContext.pr.head.sha
        let nextFiles = latestFiles
        if (commitChanged) {
          nextFiles = await client.pages<FilePatch>(nextContext.path + "/files")
          await tree.update(nextContext.pr.head.sha, await client.getToken())
        }
        await writePacket(nextContext, nextFiles)
        const text = steerMessage(
          { sha: latestContext.pr.head.sha, human: latestContext.human },
          { sha: nextContext.pr.head.sha, human: nextContext.human },
          tree.path,
          input,
        )
        if (!text) {
          latestContext = nextContext
          latestFiles = nextFiles
          return true
        }
        const messageId = await steerThread(threadId, text)
        if (!messageId) {
          steerMissed = true
          return false
        }
        steerMessageIds.push(messageId)
        latestContext = nextContext
        latestFiles = nextFiles
        hooks.onSteered?.(nextContext, commitChanged ? `commit ${nextContext.pr.head.sha.slice(0, 7)}` : "comment")
        return true
      }

      const notify = (): Promise<boolean> => {
        const next = updateChain.then(() => applyUpdate())
        updateChain = next.catch(() => { steerMissed = true })
        return next
      }

      hooks.onRegisterSteer?.(notify)

      const { review, threadId: finishedThreadId } = await runReview(
        reviewer,
        title,
        input,
        tree.path,
        shotsDir,
        latestContext.pr.head.sha,
        {
          lastReviewedSha: fresh ? undefined : latestContext.lastReviewedSha,
          prepared: tree.prepared,
          second,
          newThread: fresh || preview,
          discussionPath: fresh ? discussionPath : undefined,
        },
        discoveredId => {
          threadId = discoveredId
          if (pendingNotify && running) {
            pendingNotify = false
            void notify()
          }
        },
      )
      running = false
      await updateChain
      const finalThreadId = finishedThreadId ?? threadId
      const steeredComplete = !pendingNotify && !steerMissed && (
        !steerMessageIds.length || !finalThreadId
          ? true
          : await steerJoinedRun(finalThreadId, steerMessageIds)
      )
      const screenshots = await uploadScreenshots(
        client,
        repo,
        latestContext.pr.base?.repo?.id,
        shotsDir,
        review.screenshots ?? [],
        preview,
      )
      return { context: latestContext, files: latestFiles, review, screenshots, steeredComplete, second }
    } finally {
      await tree.remove()
    }
  } finally {
    await Promise.all([
      rm(input, { force: true }),
      rm(discussionPath, { force: true }),
      rm(input.replace(/\.md$/, "-second.md"), { force: true }),
      rm(shotsDir, { recursive: true, force: true }),
    ])
  }
}
