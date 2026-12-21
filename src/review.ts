import { createHash } from "node:crypto"
import type { Reviewer } from "../reviewers"

export interface Message {
  id: number
  user: { login: string, type: string } | null
  body: string | null
  author_association: string
  updated_at?: string
  submitted_at?: string
  pull_request_review_id?: number
  path?: string
  line?: number | null
  in_reply_to_id?: number
}

export interface Pull {
  number: number
  title: string
  body: string | null
  html_url: string
  author_association: string
  state: string
  draft: boolean
  head: { sha: string }
  changed_files: number
}

export interface FilePatch {
  filename: string
  previous_filename?: string
  patch?: string
  status: string
}

interface Finding {
  path: string
  line: number
  side: "LEFT" | "RIGHT"
  priority: "P0" | "P1" | "P2"
  body: string
}

export interface Review {
  summary: string
  findings: Finding[]
}

const trusted = (role: string) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(role)
const mention = /(?<![\w@])@smirea(?:-ai)?(?![\w-])/i
const receipt = /<!-- reviewer:([a-f0-9]{64}) -->/

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export function discussion(pr: Pull, comments: Message[], reviews: Message[], inline: Message[]) {
  const ours = reviews.filter(r => ["smirea", "smirea-ai"].includes(r.user?.login ?? "") && receipt.test(r.body ?? ""))
  const ids = new Set(ours.map(r => r.id))
  const messages = [...comments, ...reviews, ...inline].filter(m => m.body?.trim() && m.user && m.user.type !== "Bot")
    .sort((a,b) => (a.updated_at ?? a.submitted_at ?? "").localeCompare(b.updated_at ?? b.submitted_at ?? ""))
  const human = messages.filter(m => !ours.includes(m) && !ids.has(m.pull_request_review_id ?? -1))
  const enrolled = trusted(pr.author_association) || ours.length > 0 ||
    human.some(m => trusted(m.author_association) && mention.test(m.body!))
  return {
    eligible: pr.state === "open" && !pr.draft && enrolled,
    messages,
    event: digest([pr.html_url, pr.head.sha, human.map(m => [m.id, m.body, m.updated_at])]),
    receipts: new Set(ours.map(r => r.body!.match(receipt)![1])),
  }
}

// A unified hunk has two independent cursors. Context advances both.
function changedLines(file: FilePatch) {
  const lines = new Set<string>()
  let left = 0, right = 0
  for (const row of file.patch?.split("\n") ?? []) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) {
      left = Number(hunk[1])
      right = Number(hunk[2])
    } else if (row.startsWith("-")) lines.add("LEFT:" + left++)
    else if (row.startsWith("+")) lines.add("RIGHT:" + right++)
    else if (row.startsWith(" ")) { left++; right++ }
  }
  return lines
}

export function payload(head: string, reviewer: Reviewer, key: string, review: Review, files: FilePatch[]) {
  const options = Object.entries(reviewer.options ?? {}).map(([k,v]) => `${k}=${v}`)
  const model = [reviewer.model, ...options].join(" · ")
  const summary = [`**Reviewer · ${model}**`, review.summary.trim()]
  const lines = new Map(files.map(f => [f.filename, changedLines(f)]))
  const comments = []
  for (const {path, line, side, priority, body} of review.findings) {
    const text = `**[${priority}]** ${body.trim()}`
    if (Number.isInteger(line) && line > 0 && lines.get(path)?.has(`${side}:${line}`)) {
      comments.push({path, line, side, body: text})
    } else {
      // Keep a misplaced finding without letting one bad anchor reject the whole review.
      summary.push(`${path} (${side} ${line}) — ${text}`)
    }
  }
  if (!review.summary.trim()) throw new Error("Empty review summary")
  summary.push(`<!-- reviewer:${key} -->`)
  return { event: "COMMENT", commit_id: head, body: summary.join("\n\n"), comments }
}
