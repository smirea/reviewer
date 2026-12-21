import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Context, GitHub } from "./github"
import { reviewerLabel, type FilePatch, type Message } from "./review"
import { runReview } from "./t3"
import { checkout } from "./checkout"
import type { Reviewer } from "../reviewers"

function formatMessage(m: Message) {
  const location = m.path ? ` on ${m.path}${m.line ? `:${m.line}` : ""}` : ""
  return `### @${m.user?.login ?? "unknown"}${location}\n${m.body!.trim()}`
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

  const input = join(import.meta.dir, `../.cache/review-${crypto.randomUUID()}.md`)
  const title = `${repo} #${pr.number} · ${reviewerLabel(reviewer)} · ${pr.head.sha.slice(0, 7)}${preview ? " · preview" : ""}`
  try {
    await writeFile(input, sections.join("\n\n"))
    const tree = await checkout(repo, pr, await client.getToken())
    try {
      const review = await runReview(reviewer, title, input, tree.path)
      return { files, review }
    } finally {
      await tree.remove()
    }
  } finally {
    await rm(input, { force: true })
  }
}
