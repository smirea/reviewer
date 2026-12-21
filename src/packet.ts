import { mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve, sep } from "node:path"
import { uploadAsset, type Context, type GitHub } from "./github"
import { reviewerLabel, type FilePatch, type Message, type Screenshot, type UploadedScreenshot } from "./review"
import { runReview } from "./t3"
import { checkout } from "./checkout"
import type { Reviewer } from "../reviewers"

function formatMessage(m: Message) {
  const location = m.path ? ` on ${m.path}${m.line ? `:${m.line}` : ""}` : ""
  return `### @${m.user?.login ?? "unknown"}${location}\n${m.body!.trim()}`
}

async function resolveShotPath(shotsDir: string, rawPath: string): Promise<string | undefined> {
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(shotsDir, rawPath)
  try {
    const [realDir, realFile] = await Promise.all([realpath(shotsDir), realpath(candidate)])
    if (!realFile.startsWith(realDir + sep)) return undefined
    return realFile
  } catch {
    return undefined
  }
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

export async function examine(
  client: GitHub,
  repo: string,
  context: Context,
  reviewer: Reviewer,
  preview: boolean,
  onStart: () => Promise<void>,
) {
  const { pr, path, messages, lastReview, newCommentIds } = context
  await onStart()
  const files = await client.pages<FilePatch>(path + "/files")

  const earlier = lastReview ? messages.filter(m => !newCommentIds.has(m.id)) : []
  const fresh = lastReview ? messages.filter(m => newCommentIds.has(m.id)) : messages
  const sections = [
    `# ${pr.title}`,
    `${pr.html_url} at ${pr.head.sha}`,
    pr.body?.trim() || "(no description)",
  ]
  if (earlier.length) {
    sections.push("## Earlier discussion (already reviewed)\n\n" + earlier.map(formatMessage).join("\n\n"))
  }
  if (fresh.length) {
    const heading = lastReview ? "## New comments" : "## Discussion"
    sections.push(heading + "\n\n" + fresh.map(formatMessage).join("\n\n"))
  }
  const diffNote = files.length < pr.changed_files
    ? ` (showing ${files.length} of ${pr.changed_files} files; inspect remaining files in the checkout)`
    : ` (${files.length} files)`
  sections.push(
    `## Diff${diffNote}\n\n` + files.map(f => `${f.status} ${f.filename}\n${f.patch ?? "(patch omitted by GitHub; inspect in checkout)"}`).join("\n\n"),
  )

  const id = crypto.randomUUID()
  const input = join(import.meta.dir, `../.cache/review-${id}.md`)
  const shotsDir = join(import.meta.dir, `../.cache/shots-${id}`)
  const title = `${repo} #${pr.number} · ${reviewerLabel(reviewer)} · ${pr.head.sha.slice(0, 7)}${preview ? " · preview" : ""}`
  try {
    await Promise.all([
      writeFile(input, sections.join("\n\n")),
      mkdir(shotsDir, { recursive: true, mode: 0o700 }),
    ])
    const tree = await checkout(repo, pr, await client.getToken())
    try {
      const review = await runReview(reviewer, title, input, tree.path, shotsDir)
      const screenshots = await uploadScreenshots(
        client,
        repo,
        pr.base?.repo?.id,
        shotsDir,
        review.screenshots ?? [],
        preview,
      )
      return { files, review, screenshots }
    } finally {
      await tree.remove()
    }
  } finally {
    await Promise.all([
      rm(input, { force: true }),
      rm(shotsDir, { recursive: true, force: true }),
    ])
  }
}
