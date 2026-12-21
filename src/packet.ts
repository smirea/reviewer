import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Context, GitHub } from "./github"
import type { FilePatch } from "./review"
import { runReview } from "./t3"
import { checkout } from "./checkout"
import type { Reviewer } from "../reviewers"

export async function examine(client: GitHub, context: Context, reviewer: Reviewer, preview: boolean, onStart: () => Promise<void>) {
  const { pr, path, messages } = context
  const files = await client.pages<FilePatch>(path + "/files")
  const latest = await client.request<typeof pr>(path)
  if (latest.head.sha !== pr.head.sha || latest.state !== "open" || latest.draft) return
  if (files.length !== pr.changed_files) throw new Error("Incomplete GitHub file list")

  const folder = await mkdtemp(join(import.meta.dir, "../.cache/review-"))
  const input = join(folder, "review.diff")
  const label = pr.html_url.replace("https://github.com/", "").replace("/pull/", " #")
  try {
    const data = [
      `${pr.html_url} at ${pr.head.sha}`,
      pr.title, pr.body,
      "Discussion, oldest first. Only answer questions in comments marked new.",
      ...messages.map(m => JSON.stringify({
        new: context.newCommentIds.includes(m.id),
        id: m.id, author: m.user?.login, path: m.path, line: m.line, replyTo: m.in_reply_to_id, body: m.body,
      })),
      `Diff (${files.length} files)`,
      ...files.map(f => [
        `${f.status} ${JSON.stringify(f.filename)}`,
        f.patch ?? "(GitHub omitted the patch)",
      ].join("\n")),
    ].join("\n\n")
    await writeFile(input, data)
    const title = `${label} · ${reviewer.model} · ${pr.head.sha.slice(0,7)}${preview ? " · preview" : ""}`
    const tree = await checkout(pr)
    try {
      await onStart()
      const review = await runReview(reviewer, title, input, tree.path)
      return { files, review }
    } finally {
      await tree.remove()
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
