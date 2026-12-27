import { createHash } from "node:crypto"
import { largePrLines, secondReviewers, type Family, type Reviewer, type ReviewerId } from "../reviewers"

export interface Message {
  node_id: string
  id: number
  user: { login: string, type: string } | null
  body: string | null
  author_association: string
  updated_at?: string
  submitted_at?: string
  commit_id?: string
  pull_request_review_id?: number
  path?: string
  line?: number | null
  in_reply_to_id?: number
}

export interface Pull {
  node_id: string
  number: number
  title: string
  body: string | null
  html_url: string
  author_association: string
  state: string
  draft: boolean
  head: { sha: string }
  base?: { repo?: { id?: number } }
  changed_files: number
}

export interface FilePatch {
  filename: string
  patch?: string
  status: string
  additions?: number
  deletions?: number
  changes?: number
  previous_filename?: string
}

export interface Commit {
  sha: string
  commit: {
    message: string
    author?: { name?: string, email?: string } | null
  }
  author?: { login?: string } | null
}

type FoundBy = "lead" | "second" | "both"

interface HighLevelFinding {
  priority: "P0" | "P1" | "P2"
  foundBy?: FoundBy
  body: string
}

interface Finding {
  path: string
  line: number
  side: "LEFT" | "RIGHT"
  priority: "P0" | "P1" | "P2"
  foundBy?: FoundBy
  body: string
}

export interface Screenshot {
  path: string
  caption: string
}

export interface UploadedScreenshot {
  url: string
  caption: string
}

export interface Stage1Review {
  proceed: boolean
  escalate?: boolean
  gutCheck: string
  skeptical: {
    whyHere: string
    existingSolutions: string
    realAskVsBuilt: string
  }
  verdicts: Record<string, string>
  leadThreadId: string
  highLevelFindings: HighLevelFinding[]
  notesForStage2: string[]
  answers: string[]
}

export interface Review {
  // Keyed by the points in the review prompt; schema.json requires every one.
  verdicts: Record<string, string>
  approve?: boolean
  answers: string[]
  highLevelFindings?: HighLevelFinding[]
  findings: Finding[]
  screenshots?: Screenshot[]
  secondReviewed?: boolean
  leadThreadId?: string
  secondThreadId?: string
}

export const maxStage1Rounds = 2
export const trusted = (role: string) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(role)
const receipt = /<!-- reviewer:(?:(stage1):)?([a-f0-9]{64}) -->/
const seenUntil = /<!-- reviewer-seen:(\S*) -->/
const timestamp = (m: Message) => m.updated_at ?? m.submitted_at ?? ""
const effortKeys = new Set(["thought_level", "effort", "reasoningEffort", "reasoning_effort"])

function mentionPattern(appSlug?: string) {
  if (!appSlug) return /(?<![\w@])@smirea(?:-ai)?(?![\w-])/i
  const escaped = appSlug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\w@])@(?:smirea(?:-ai)?|${escaped}(?:\\[bot\\])?)(?![\\w-])`, "i")
}

// Records the newest human comment a review took into account, so one that arrived while it ran still counts as new.
export function seenMarker(human: Message[]) {
  return `\n<!-- reviewer-seen:${human.map(timestamp).sort().at(-1) ?? ""} -->`
}

// A late comment can wait for a follow-up review, but a new commit outdates the findings. So does a late comment in
// Stage 1: it can change the request being judged, and Stage 1 only gets a limited number of rounds.
export function isOutdated(
  stage: "stage1" | "stage2" | undefined,
  reviewed: { event: string, pr: Pull },
  current: { event: string, pr: Pull },
) {
  return current.pr.head.sha !== reviewed.pr.head.sha || (stage !== "stage2" && current.event !== reviewed.event)
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export function reviewerLabel(reviewer: Reviewer) {
  const options = Object.entries(reviewer.options ?? {}).map(([k, v]) => effortKeys.has(k) ? String(v) : `${k}=${v}`)
  return [reviewer.name, reviewer.model, ...options].filter(Boolean).join(" · ")
}

export function inferPriorReviewers(priorBodies: string[], candidates: Reviewer[]) {
  if (!priorBodies.length) return undefined
  const headers = priorBodies.map(body => (body.split("\n", 1)[0] ?? "").trim())
  const matched = candidates.filter(candidate => {
    const label = reviewerLabel(candidate)
    return headers.some(header => header === label || header.startsWith(`${label} · `) || header.includes(`· ${label}`))
  })
  return matched.length ? matched : undefined
}

function modelFamily(name: string): Family {
  if (/gemini|antigravity/i.test(name)) return "gemini"
  if (/claude/i.test(name)) return "claude"
  return /gpt|codex/i.test(name) ? "gpt" : "other"
}

// Commit subjects end in "(by harness/model)". An untagged commit is undefined; merges say nothing about the author.
function authorFamilies(commits: Commit[]) {
  return new Set(commits
    .map(c => c.commit.message.split("\n", 1)[0]!.trim())
    .filter(subject => !/^Merge (branch|pull request|remote-tracking branch) /.test(subject))
    .map(subject => {
      const tag = /\(by ([\w.-]+\/[\w.-]+)\)$/i.exec(subject)?.[1]
      return tag && modelFamily(tag)
    }))
}

// When every commit agrees on the author there is nothing left for the selector model to decide.
export function reviewerFromTags(commits: Commit[]): ReviewerId | undefined {
  const picks = new Set([...authorFamilies(commits)].map(family => family && (family === "gpt" ? "opus" : "astra")))
  const [pick] = picks
  return picks.size === 1 && pick ? pick : undefined
}

const sourceFile = /\.(?:[cm]?[jt]sx?|svelte|vue|astro|html|s?css|swift|kts?|java|py|rb|go|rs|c|cc|cpp|h|hpp|m|mm|metal|sql|sh)$/i
const notSource = /(?:^|\/)(?:__)?(?:fixtures?|snapshots?|mocks?|generated|vendor|dist|build|assets|public|static|seeds?)(?:__)?\/|\.(?:min|gen|generated|snap|d)\./i

export function isLargePr(files: FilePatch[]) {
  const source = files.filter(f => sourceFile.test(f.filename) && !notSource.test(f.filename))
  return source.reduce((sum, f) => sum + (f.changes ?? 0), 0) >= largePrLines
}

export function pickSecondReviewer(lead: Reviewer, commits: Commit[]): Reviewer {
  const authors = authorFamilies(commits)
  const others = secondReviewers.filter(r => r.family !== modelFamily(lead.model))
  return (others.find(r => !authors.has(r.family)) ?? others[0]!).reviewer
}

const multiReview = "**multi-review** with"

function multiReviewHeaders(priorBodies: string[]) {
  return priorBodies.map(body => body.split("\n", 1)[0]!).filter(header => header.includes(multiReview))
}

// The fix rounds after a two-model review go to the lead alone.
export function hasMultiReview(priorBodies: string[]) {
  return multiReviewHeaders(priorBodies).length > 0
}

export function needsStage1(stage1Rounds: number, hasStage2Review: boolean) {
  return !hasStage2Review && stage1Rounds < maxStage1Rounds
}

export function formatDiffStat(files: FilePatch[], totalFiles = files.length) {
  let additions = 0
  let deletions = 0
  let added = 0
  let modified = 0
  let deleted = 0
  let renamed = 0
  for (const f of files) {
    additions += f.additions ?? 0
    deletions += f.deletions ?? 0
    if (f.status === "added") added++
    else if (f.status === "removed" || f.status === "deleted") deleted++
    else if (f.status === "renamed") renamed++
    else modified++
  }
  const counts = [`${added} added`, `${modified} modified`, `${deleted} deleted`]
  if (renamed) counts.push(`${renamed} renamed`)
  const shown = files.length < totalFiles ? ` (showing ${files.length} of ${totalFiles} files)` : ""
  const summary = `${totalFiles} file${totalFiles === 1 ? "" : "s"} changed (+${additions} / -${deletions}) — ${counts.join(", ")}${shown}`
  const rows = files.map(f => {
    const name = f.previous_filename ? `${f.previous_filename} -> ${f.filename}` : f.filename
    const delta = f.additions !== undefined || f.deletions !== undefined
      ? `+${f.additions ?? 0} / -${f.deletions ?? 0}`
      : `${f.changes ?? 0} changes`
    return `- ${f.status} ${name} (${delta})`
  })
  return [summary, ...rows].join("\n")
}

// Fix rounds mostly check what changed, so a large PR gets one more full review before it is approved. That one is a
// multi-review too, so it happens once however many rounds follow.
export function needsFreshReview(review: Review, files: FilePatch[], stage2Bodies: string[]) {
  const [first, ...later] = multiReviewHeaders(stage2Bodies)
  return reviewEvent(review) === "APPROVE" && isLargePr(files) && !later.length && !!first && /^\*\*\d+ finding/.test(first)
}

export function classificationInput(pr: Pull, commits: Commit[], messages: Message[]) {
  const sections = [
    `PR: ${pr.title}`,
    pr.body?.trim() ? `Description:\n${pr.body.trim().slice(0, 4000)}` : "Description: (none)",
  ]
  if (commits.length) {
    const lines = commits.slice(0, 50).map(c => {
      const who = [c.author?.login, c.commit.author?.name].filter(Boolean).join(" / ")
      return `- ${c.sha.slice(0, 7)}${who ? ` (${who})` : ""}: ${c.commit.message.trim()}`
    })
    sections.push(`Commits (${commits.length}):\n${lines.join("\n")}`)
  }
  if (messages.length) {
    const lines = messages.slice(0, 30).map(m =>
      `- @${m.user?.login ?? "unknown"}: ${m.body!.trim().slice(0, 600)}`,
    )
    sections.push(`Comments:\n${lines.join("\n")}`)
  }
  return sections.join("\n\n").slice(0, 24_000)
}

export function discussion(pr: Pull, comments: Message[], reviews: Message[], inline: Message[], appSlug?: string) {
  const ourLogins = new Set(["smirea", "smirea-ai"])
  if (appSlug) ourLogins.add(`${appSlug.toLowerCase()}[bot]`)
  const ours = reviews.filter(r => ourLogins.has((r.user?.login ?? "").toLowerCase()) && receipt.test(r.body ?? ""))
  const ids = new Set(ours.map(r => r.id))
  const isOurs = (m: Message) => ours.includes(m) || ids.has(m.pull_request_review_id ?? -1)
  const messages = [...comments, ...reviews, ...inline]
    .filter(m => m.body?.trim() && m.user && (isOurs(m) || m.user.type !== "Bot"))
    .sort((a, b) => timestamp(a).localeCompare(timestamp(b)))
  const human = messages.filter(m => !isOurs(m))
  const mention = mentionPattern(appSlug)
  const invited = (m: Message) => trusted(m.author_association) && mention.test(m.body!)
  const enrolled = trusted(pr.author_association) || ours.length > 0 || human.some(invited)
  const latest = ours.toSorted((a, b) => timestamp(a).localeCompare(timestamp(b))).at(-1)
  const lastReview = latest && timestamp(latest)
  const lastSeen = latest?.body?.match(seenUntil)?.[1] ?? lastReview ?? ""
  const newCommentIds = new Set(human.filter(m => timestamp(m) > lastSeen || !lastReview).map(m => m.id))
  const stage1Reviews = ours.filter(r => r.body!.match(receipt)?.[1] === "stage1")
  const stage2Reviews = ours.filter(r => r.body!.match(receipt)?.[1] !== "stage1")
  return {
    eligible: pr.state === "open" && !pr.draft && enrolled,
    messages,
    human,
    lastReview,
    lastReviewedSha: latest?.commit_id,
    newCommentIds,
    hasNewDiscussion: !lastReview || newCommentIds.size > 0,
    stage1Rounds: stage1Reviews.length,
    hasStage2Review: stage2Reviews.length > 0,
    // On first discovery acknowledge the invitation and fresh comments, not older history.
    acknowledgements(started: string) {
      return human.filter(m =>
        lastReview ? newCommentIds.has(m.id) : timestamp(m) >= started || invited(m)
      ).map(m => m.node_id)
    },
    event: digest([pr.html_url, pr.head.sha, human.map(m => [m.id, m.body, m.updated_at])]),
    receipts: new Set(ours.map(r => r.body!.match(receipt)![2]!)),
    priorBodies: ours.map(r => r.body ?? ""),
    stage2Bodies: stage2Reviews.map(r => r.body ?? ""),
  }
}

// A unified hunk has two independent cursors. Context lines are valid inline anchors on RIGHT.
function diffLines(file: FilePatch) {
  const lines = new Set<string>()
  let left = 0, right = 0
  for (const row of file.patch?.split("\n") ?? []) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) {
      left = Number(hunk[1])
      right = Number(hunk[2])
    } else if (row.startsWith("-")) lines.add("LEFT:" + left++)
    else if (row.startsWith("+")) lines.add("RIGHT:" + right++)
    else if (row.startsWith(" ")) {
      lines.add("RIGHT:" + right)
      left++
      right++
    }
  }
  return lines
}

function reviewEvent(review: Review): "APPROVE" | "REQUEST_CHANGES" | "COMMENT" {
  if (review.findings.length || review.highLevelFindings?.length) return "REQUEST_CHANGES"
  return review.approve === false ? "COMMENT" : "APPROVE"
}

function multiReviewHeaderParts(label: string, reviewer: Reviewer, second?: Reviewer, secondReviewed?: boolean) {
  const parts = [label]
  // Only claim a second opinion that arrived.
  const compared = second && secondReviewed ? second : undefined
  if (compared) parts.push(`${multiReview} ${reviewerLabel(compared)}`)
  else if (second) parts.push(`second reviewer (${reviewerLabel(second)}) unavailable`)
  const credit = (foundBy?: FoundBy) => {
    if (!compared || !foundBy) return ""
    const names = { lead: reviewer.model, second: compared.model, both: `both ${reviewer.model} and ${compared.model}` }
    return `\n\n_Multi-review: found by ${names[foundBy]}_`
  }
  return { parts, credit }
}

// Stage 1 never approves and never posts inline comments.
export function stage1Payload(
  head: string,
  reviewer: Reviewer,
  key: string,
  stage1: Stage1Review,
  round: number,
  allowAnswers = true,
) {
  const highLevel = stage1.highLevelFindings ?? []
  const count = highLevel.length
  const event: "REQUEST_CHANGES" | "COMMENT" = count ? "REQUEST_CHANGES" : "COMMENT"
  const roundNote = round > 1 ? ` (round ${round} of ${maxStage1Rounds})` : ""
  const badge = count
    ? `**Stage 1${roundNote} · ${count} approach finding${count === 1 ? "" : "s"}**`
    : `**Stage 1${roundNote} · Approach clear (proceed to Stage 2)**`
  const summary = [`${badge} · ${reviewerLabel(reviewer)}`]
  if (stage1.escalate && round >= maxStage1Rounds) {
    summary.push(
      `> **Needs owner input (@smirea):** Stage 1 reached its ${maxStage1Rounds}-round limit without resolving the approach disagreement below. Reply with your call to unblock Stage 2.`,
    )
  }
  for (const { priority, body } of highLevel) {
    const text = body.trim()
    if (text) summary.push(`**[${priority}]** ${text}`)
  }
  if (allowAnswers) {
    for (const answer of stage1.answers) {
      const text = answer.trim()
      if (text) summary.push(text)
    }
  }
  const detailLines = [
    `**Gut check:** ${stage1.gutCheck.trim()}`,
    `**Why here / why now:** ${stage1.skeptical.whyHere.trim()}`,
    `**Existing / simpler solutions:** ${stage1.skeptical.existingSolutions.trim()}`,
    `**Real ask vs. what was built:** ${stage1.skeptical.realAskVsBuilt.trim()}`,
    Object.entries(stage1.verdicts)
      .map(([point, verdict]) => `- **${point[0]!.toUpperCase()}${point.slice(1)}:** ${verdict.trim()}`)
      .join("\n"),
  ]
  if (stage1.notesForStage2.length) {
    detailLines.push(`**Notes for Stage 2:**\n${stage1.notesForStage2.map(n => `- ${n.trim()}`).join("\n")}`)
  }
  summary.push(`<details>\n<summary>Stage 1 approach check</summary>\n\n${detailLines.join("\n\n")}\n</details>`)
  summary.push(`<!-- reviewer:stage1:${key} -->`)
  return { event, commit_id: head, body: summary.join("\n\n"), comments: [] as { path: string, line: number, side: "LEFT" | "RIGHT", body: string }[] }
}

export function payload(
  head: string,
  reviewer: Reviewer,
  key: string,
  review: Review,
  files: FilePatch[],
  allowAnswers = true,
  screenshots: UploadedScreenshot[] = [],
  second?: Reviewer,
) {
  const highLevel = review.highLevelFindings ?? []
  const count = highLevel.length + review.findings.length
  const event = reviewEvent(review)
  const { parts, credit } = multiReviewHeaderParts(reviewerLabel(reviewer), reviewer, second, review.secondReviewed)
  if (count) parts.unshift(`**${count} finding${count === 1 ? "" : "s"}**`)
  const header = parts.join(" · ")
  const summary = [header]
  if (event === "APPROVE") {
    summary.push(Object.entries(review.verdicts)
      .map(([point, verdict]) => `- **${point[0]!.toUpperCase()}${point.slice(1)}:** ${verdict.trim()}`)
      .join("\n"))
  }
  for (const { priority, body, foundBy } of highLevel) {
    const text = body.trim()
    if (text) summary.push(`**[${priority}]** ${text}${credit(foundBy)}`)
  }
  if (allowAnswers) {
    for (const answer of review.answers) {
      const text = answer.trim()
      if (text) summary.push(text)
    }
  }
  const lines = new Map(files.map(f => [f.filename, diffLines(f)]))
  const comments = []
  for (const { path, line, side, priority, body, foundBy } of review.findings) {
    const text = `**[${priority}]** ${body.trim()}${credit(foundBy)}`
    if (Number.isInteger(line) && line > 0 && lines.get(path)?.has(`${side}:${line}`)) {
      comments.push({ path, line, side, body: text })
    } else {
      // Keep a misplaced finding without letting one bad anchor reject the whole review.
      summary.push(`${path} (${side} ${line}) — ${text}`)
    }
  }
  for (const { url, caption } of screenshots) {
    const text = caption.trim()
    const alt = text.replaceAll("]", "\\]")
    summary.push(text ? `**${text}**\n![${alt}](${url})` : `![screenshot](${url})`)
  }
  summary.push(`<!-- reviewer:${key} -->`)
  return { event, commit_id: head, body: summary.join("\n\n"), comments }
}

export function stage1CheckOutcome(findingCount: number, reviewer: Reviewer, round: number, escalated?: boolean) {
  const label = reviewerLabel(reviewer)
  const roundNote = round > 1 ? ` (round ${round}/${maxStage1Rounds})` : ""
  if (escalated && round >= maxStage1Rounds) {
    return {
      conclusion: "action_required" as const,
      title: `Stage 1 escalated${roundNote} · ${label}`,
      summary: "Stage 1 reached its 2-round limit with an unresolved approach disagreement. Owner input requested.",
    }
  }
  const countText = `${findingCount} approach finding${findingCount === 1 ? "" : "s"}`
  return {
    conclusion: "action_required" as const,
    title: `Stage 1${roundNote} · ${countText} · ${label}`,
    summary: `Stage 1 requested approach changes (${countText}) before running Stage 2 detailed review.`,
  }
}

export function checkOutcome(
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
  findingCount: number,
  reviewer: Reviewer,
) {
  const label = reviewerLabel(reviewer)
  if (event === "APPROVE") {
    return {
      conclusion: "success" as const,
      title: `Approved · ${label}`,
      summary: "No actionable findings.",
    }
  }
  if (event === "REQUEST_CHANGES") {
    const countText = `${findingCount} finding${findingCount === 1 ? "" : "s"}`
    return {
      conclusion: "action_required" as const,
      title: `${countText} · ${label}`,
      summary: `Reviewer requested changes (${countText}). See the PR review for details.`,
    }
  }
  return {
    conclusion: "action_required" as const,
    title: `Answered (earlier findings open) · ${label}`,
    summary: "Reviewer replied to follow-up discussion while earlier findings remain unresolved.",
  }
}

export function formatMessage(m: Message) {
  const location = m.path ? ` on ${m.path}${m.line ? `:${m.line}` : ""}` : ""
  return `### @${m.user?.login ?? "unknown"}${location}\n${(m.body ?? "").trim()}`
}

export function steerMessage(
  prev: { sha: string, human: Message[] },
  next: { sha: string, human: Message[] },
  worktree: string,
  inputPath: string,
): string | undefined {
  const parts: string[] = []
  if (next.sha !== prev.sha) {
    parts.push(
      `New commit pushed (${next.sha.slice(0, 7)}, full SHA ${next.sha}). The worktree at ${JSON.stringify(worktree)} has been checked out to this commit and the review packet at ${JSON.stringify(inputPath)} now contains the updated diff and discussion. Re-check against the new commit and anchor inline findings to the updated diff.`,
    )
  }
  const prevBodies = new Map(prev.human.map(m => [m.id, m.body ?? ""]))
  const fresh = next.human.filter(m => !prevBodies.has(m.id) || prevBodies.get(m.id) !== (m.body ?? ""))
  if (fresh.length) {
    parts.push(`New human comment(s) on the PR:\n\n${fresh.map(formatMessage).join("\n\n")}`)
  }
  if (!parts.length) return undefined
  parts.push(
    `The review packet at ${JSON.stringify(inputPath)} has been updated. Work this into the review you are doing now, without starting over, and return it in the format you were already given.`,
  )
  return parts.join("\n\n")
}
