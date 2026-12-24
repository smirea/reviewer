import { mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve, sep } from "node:path"
import { uploadAsset, type Context, type GitHub } from "./github"
import {
  formatDiffStat,
  hasMultiReview,
  isLargePr,
  needsStage1,
  pickSecondReviewer,
  steerMessage,
  type FilePatch,
  type Message,
  type Review,
  type Screenshot,
  type Stage1Review,
  type UploadedScreenshot,
} from "./review"
import { runStage1, runStage2, steerJoinedRun, steerThread } from "./t3"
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

function formatStage1Brief(context: Context, files: FilePatch[], discussion: string[]) {
  const { pr } = context
  return [
    `# ${pr.title}`,
    `${pr.html_url} at ${pr.head.sha}`,
    pr.body?.trim() || "(no description)",
    ...discussion,
    `## Diffstat\n\n${formatDiffStat(files, pr.changed_files)}`,
  ].join("\n\n")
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
    `## Diffstat\n\n${formatDiffStat(files, pr.changed_files)}`,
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

export interface PrThreads {
  pickerThreadId?: string
  stage1LeadThreadId?: string
  stage1SecondThreadId?: string
  stage2LeadThreadId?: string
}

export interface ExamineHooks {
  onStart: () => Promise<void>
  onStage?: (stage: "stage1" | "stage2", round?: number) => Promise<void>
  onThreads?: (threads: PrThreads) => void
  onAcknowledge?: (context: Context) => Promise<void>
  onRegisterSteer?: (notify: () => Promise<boolean>) => void
  onSteered?: (context: Context, kind: string) => void
}

export type ExamineResult =
  | {
    stage: "stage1"
    round: number
    context: Context
    files: FilePatch[]
    stage1: Stage1Review
    steeredComplete: boolean
    second?: Reviewer
  }
  | {
    stage: "stage2"
    context: Context
    files: FilePatch[]
    review: Review
    screenshots: UploadedScreenshot[]
    steeredComplete: boolean
    second?: Reviewer
  }

export async function examine(
  client: GitHub,
  repo: string,
  context: Context,
  reviewer: Reviewer,
  preview: boolean,
  hooks: ExamineHooks,
  options: {
    fresh?: boolean
    stage1Only?: boolean
    threads?: PrThreads
  } = {},
): Promise<ExamineResult> {
  const { fresh = false, stage1Only = false } = options
  await hooks.onStart()
  let latestContext = context
  let latestFiles = await client.pages<FilePatch>(context.path + "/files")
  const commits = await client.commits(repo, context.pr.number)

  const id = crypto.randomUUID()
  const diffPacketPath = join(import.meta.dir, `../.cache/review-${id}.md`)
  const stage1BriefPath = diffPacketPath.replace(/\.md$/, "-stage1-brief.md")
  const discussionPath = diffPacketPath.replace(/\.md$/, "-discussion.md")
  const shotsDir = join(import.meta.dir, `../.cache/shots-${id}`)
  const title = `${repo} #${context.pr.number}${preview ? " · preview" : ""}`

  const writePackets = async (ctx: Context, files: FilePatch[], hideDiscussion = false) => {
    // A Stage 1 preview on an already-reviewed PR keeps human discussion but drops our own prior reviews so the gut check stays blind.
    const discussion = preview && stage1Only
      ? (ctx.human.length ? ["## Discussion\n\n" + ctx.human.map(formatMessage).join("\n\n")] : [])
      : formatDiscussion(ctx)
    if (hideDiscussion) await writeFile(discussionPath, discussion.join("\n\n"))
    const visible = hideDiscussion
      ? ["(This PR was discussed and reviewed before. That is left out on purpose, so you judge it with fresh eyes.)"]
      : discussion
    await Promise.all([
      writeFile(stage1BriefPath, formatStage1Brief(ctx, files, visible)),
      writeFile(diffPacketPath, formatPacket(ctx, files, visible)),
    ])
  }

  const savedThreads: PrThreads = { ...options.threads }
  const shouldRunStage1 = !fresh && (stage1Only || (preview ? true : needsStage1(latestContext.stage1Rounds, latestContext.hasStage2Review)))
  const stage1Round = preview ? 1 : latestContext.stage1Rounds + 1

  try {
    await Promise.all([
      writePackets(latestContext, latestFiles, fresh),
      mkdir(shotsDir, { recursive: true, mode: 0o700 }),
    ])
    const tree = await checkout(repo, latestContext.pr, await client.getToken())
    try {
      let threadId: string | undefined = savedThreads.pickerThreadId
      let running = true
      let pendingNotify = false
      let steerMissed = false
      let updateChain: Promise<unknown> = Promise.resolve()
      const steerMessageIds: string[] = []
      let hideDiscussion = fresh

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
        await writePackets(nextContext, nextFiles, hideDiscussion)
        const text = steerMessage(
          { sha: latestContext.pr.head.sha, human: latestContext.human },
          { sha: nextContext.pr.head.sha, human: nextContext.human },
          tree.path,
          diffPacketPath,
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

      const onDiscoveredThread = (discoveredId: string) => {
        threadId = discoveredId
        if (savedThreads.pickerThreadId !== discoveredId) {
          savedThreads.pickerThreadId = discoveredId
          hooks.onThreads?.({ ...savedThreads })
        }
        if (pendingNotify && running) {
          pendingNotify = false
          void notify()
        }
      }

      let startedPicker = false

      if (shouldRunStage1) {
        await hooks.onStage?.("stage1", stage1Round)
        const stage1Second = stage1Round === 1 && isLargePr(latestFiles)
          ? pickSecondReviewer(reviewer, commits)
          : undefined
        const { stage1, threadId: pickerId } = await runStage1({
          reviewer,
          second: stage1Second,
          title,
          pickerThreadId: savedThreads.pickerThreadId,
          newThread: preview && !savedThreads.pickerThreadId,
          round: stage1Round,
          priorStage1ThreadId: savedThreads.stage1LeadThreadId,
          stage1BriefPath,
          diffPacketPath,
          worktree: tree.path,
          shotsDir,
          headSha: latestContext.pr.head.sha,
          lastReviewedSha: preview ? undefined : latestContext.lastReviewedSha,
          prepared: tree.prepared,
          onThread: onDiscoveredThread,
        })
        startedPicker = true
        threadId = pickerId
        savedThreads.pickerThreadId = pickerId
        savedThreads.stage1LeadThreadId = stage1.leadThreadId
        if (stage1.secondThreadId) savedThreads.stage1SecondThreadId = stage1.secondThreadId
        hooks.onThreads?.({ ...savedThreads })

        if (stage1Only || !stage1.proceed) {
          running = false
          await updateChain
          const steeredComplete = !pendingNotify && !steerMissed && (
            !steerMessageIds.length || !threadId
              ? true
              : await steerJoinedRun(threadId, steerMessageIds)
          )
          return {
            stage: "stage1",
            round: stage1Round,
            context: latestContext,
            files: latestFiles,
            stage1,
            steeredComplete,
            second: stage1Second,
          }
        }
      }

      await hooks.onStage?.("stage2")
      hideDiscussion = fresh
      const stage2Second = (fresh || (isLargePr(latestFiles) && !hasMultiReview(latestContext.stage2Bodies)))
        ? pickSecondReviewer(reviewer, commits)
        : undefined
      const stage1ThreadIds = [savedThreads.stage1LeadThreadId, savedThreads.stage1SecondThreadId]
        .filter((t): t is string => !!t)
      const { review, threadId: finishedThreadId } = await runStage2({
        reviewer,
        second: stage2Second,
        title,
        pickerThreadId: savedThreads.pickerThreadId,
        newThread: preview && !startedPicker && !savedThreads.pickerThreadId,
        stage1ThreadIds,
        priorStage2ThreadId: savedThreads.stage2LeadThreadId,
        diffPacketPath,
        worktree: tree.path,
        shotsDir,
        headSha: latestContext.pr.head.sha,
        lastReviewedSha: fresh || preview ? undefined : latestContext.lastReviewedSha,
        prepared: tree.prepared,
        fresh,
        discussionPath: fresh ? discussionPath : undefined,
        onThread: onDiscoveredThread,
      })
      running = false
      await updateChain
      const finalThreadId = finishedThreadId ?? threadId
      savedThreads.pickerThreadId = finalThreadId
      if (review.leadThreadId && !fresh) savedThreads.stage2LeadThreadId = review.leadThreadId
      hooks.onThreads?.({ ...savedThreads })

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
      return {
        stage: "stage2",
        context: latestContext,
        files: latestFiles,
        review,
        screenshots,
        steeredComplete,
        second: stage2Second,
      }
    } finally {
      await tree.remove()
    }
  } finally {
    await Promise.all([
      rm(diffPacketPath, { force: true }),
      rm(stage1BriefPath, { force: true }),
      rm(discussionPath, { force: true }),
      rm(shotsDir, { recursive: true, force: true }),
    ])
  }
}
