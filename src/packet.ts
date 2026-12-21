import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import type { Context, GitHub } from "./github"
import type { FilePatch } from "./review"
import { runReview } from "./t3"
import type { Reviewer } from "../reviewers"

export async function examine(client: GitHub, context: Context, reviewer: Reviewer, preview: boolean) {
  const {pr, path, messages} = context
  const files = await client.pages<FilePatch>(path + "/files")
  const latest = await client.request<typeof pr>(path)
  if (latest.head.sha !== pr.head.sha || latest.state !== "open" || latest.draft) return
  if (files.length !== pr.changed_files) throw new Error("Incomplete GitHub file list")

  const data = [
    `${pr.html_url} at ${pr.head.sha}`,
    pr.title, pr.body,
    "Discussion, oldest first",
    ...messages.map(m => JSON.stringify({
      id: m.id, author: m.user?.login, path: m.path, line: m.line, replyTo: m.in_reply_to_id, body: m.body,
    })),
    `Diff (${files.length} files)`,
    ...files.map(f => `${f.status} ${JSON.stringify(f.filename)}\n${f.patch ?? "(GitHub omitted the patch)"}`),
  ].join("\n\n")
  const folder = join(import.meta.dir, "../.cache")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const input = join(folder, crypto.randomUUID() + ".diff")
  const label = pr.html_url.replace("https://github.com/", "").replace("/pull/", " #")
  try {
    await Bun.write(input, data, { mode: 0o600 })
    const title = `${label} · ${reviewer.model} · ${pr.head.sha.slice(0,7)}${preview ? " · preview" : ""}`
    const review = await runReview(reviewer, title, input)
    return { files, review }
  } finally {
    await rm(input, { force: true })
  }
}
