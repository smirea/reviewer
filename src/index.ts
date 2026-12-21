import { Database } from "bun:sqlite"
import { mkdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { reviewers, prompt } from "../reviewers"
import { HttpError, login, type Context, type GitHub } from "./github"
import { examine } from "./packet"
import { digest, payload } from "./review"

const [command, url] = Bun.argv.slice(2)
if (!["scan", "preview", "run"].includes(command) || (command === "preview") !== !!url) {
  throw new Error("Usage: bun src/index.ts scan | preview <PR URL> | run")
}
if (!prompt.trim() || !reviewers.length || reviewers.some(r => !r.provider.trim() || !r.model.trim())) {
  throw new Error("Set a prompt and at least one provider and model in reviewers.ts")
}
for (const tool of ["t3", "gh"]) if (!Bun.which(tool)) throw new Error(`Missing ${tool} on PATH`)
const [owner, ai] = await Promise.all([login("smirea"), login("smirea-ai")])
const accounts = [owner, ai]
const cache = join(import.meta.dir, "../.cache")
mkdirSync(cache, {recursive:true, mode:0o700})
const storage = join(cache,"state.sqlite")
const db = new Database(command === "run" ? storage : ":memory:")
const started = command === "run" ? statSync(storage).birthtime.toISOString() : ""
db.run("CREATE TABLE IF NOT EXISTS scans (pr TEXT PRIMARY KEY, stamp TEXT, until_ms INTEGER)")
db.run("CREATE TABLE IF NOT EXISTS drafts (key TEXT PRIMARY KEY, body TEXT)")
const recent = db.query("SELECT 1 FROM scans WHERE pr=? AND stamp=? AND until_ms>?")
const remember = db.query("INSERT OR REPLACE INTO scans VALUES (?, ?, ?)")
const log = (...values: unknown[]) => console.log(new Date().toISOString(), ...values)

async function asReviewer(client: GitHub, send: (account: GitHub) => Promise<unknown>) {
  try {
    await send(ai)
    return ai.account
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404 && client !== ai)) throw error
    await send(client)
    return client.account
  }
}

async function acknowledge(client: GitHub, context: Context) {
  if (command !== "run" || !context.eligible) return
  // GitHub stores one reaction per account, subject and emoji, including across retries.
  for (const id of [context.pr.node_id, ...context.acknowledgements(started)]) {
    try {
      await asReviewer(client, sender => sender.eyes(id))
    } catch (error) {
      console.error("Unable to react", context.pr.html_url, error)
    }
  }
}

async function processPull(client: GitHub, repo: string, number: number) {
  const context = await client.load(repo, number)
  const { pr, eligible, event, receipts } = context
  if (command === "scan") {
    console.log(eligible ? "eligible" : "skipped", pr.html_url)
    return
  }
  const preview = command === "preview"
  if (!eligible && !preview) return
  let acknowledged = false
  for (const reviewer of reviewers) {
    const key = digest([event, reviewer])
    if (!preview && receipts.has(key)) continue
    const draft = db.query<{body:string},[string]>("SELECT body FROM drafts WHERE key=?").get(key)
    let body
    if (draft) body = JSON.parse(draft.body)
    else {
      log("Reviewing", pr.html_url, reviewer.model, pr.head.sha)
      const result = await examine(client, context, reviewer, preview, async () => {
        if (!acknowledged) await acknowledge(client, context)
        acknowledged = true
      })
      if (!result) return
      body = payload(pr.head.sha, reviewer, key, result.review, result.files, context.newCommentIds)
      if (preview) {
        console.log(JSON.stringify(body, null, 2))
        continue
      }
      // A GitHub outage should retry delivery without starting another model turn.
      db.run("INSERT OR REPLACE INTO drafts VALUES (?,?)",[key, JSON.stringify(body)])
    }
    const current = await client.load(repo, number)
    if (current.eligible && current.event === event && !current.receipts.has(key)) {
      const account = await asReviewer(client, sender => sender.request(context.path + "/reviews", body))
      log("Reviewed", pr.html_url, account, reviewer.model, body.comments.length, "inline")
    } else log("Skipping stale or delivered review", pr.html_url)
    db.run("DELETE FROM drafts WHERE key=?",[key])
  }
}

const active = new Map<string, string>()
async function scan(client: GitHub) {
  const queue = await client.search()
  const worker = async () => {
    for (;;) {
      const candidate = queue.shift()
      if (!candidate) break
      const {repository:{nameWithOwner:repo}, number} = candidate
      const pr = `${repo}#${number}`
      const stamp = digest([candidate,reviewers])
      if (active.has(pr)) {
        // Acknowledge a reply even when the previous turn is still working.
        if (active.get(pr) !== stamp) {
          active.set(pr, stamp)
          await acknowledge(client, await client.load(repo, number))
        }
        continue
      }
      if (recent.get(pr,stamp,Date.now())) continue
      if (active.size >= 4) break
      active.set(pr, stamp)
      try {
        await processPull(client,repo,number)
        // Reconcile periodically even if GitHub's search index misses an edited comment.
        remember.run(pr,stamp,Date.now()+30*60_000)
      } catch (error) {
        console.error(new Date().toISOString(),pr,error)
        remember.run(pr,stamp,Date.now()+5*60_000)
        process.exitCode = 1
      } finally {
        active.delete(pr)
      }
    }
  }
  await Promise.all([worker(),worker()])
}

if (command === "preview") {
  const match = /^https:\/\/github\.com\/(smirea(?:-ai)?)\/([\w.-]+)\/pull\/(\d+)\/?$/i.exec(url)
  const client = accounts.find(c => c.account === match?.[1].toLowerCase())
  if (!client || !match) throw new Error("Expected a GitHub PR URL under smirea or smirea-ai")
  await processPull(client, `${client.account}/${match[2]}`, Number(match[3]))
} else {
  // launchd skips ticks during a long review. Keep scanning until all active jobs finish.
  if (command === "run") setInterval(scanAll, 60_000).unref()
  await scanAll()
}

async function scanAll() {
  const results = await Promise.allSettled(accounts.map(scan))
  for (const r of results) if (r.status === "rejected") {
    console.error(r.reason)
    process.exitCode = 1
  }
}
