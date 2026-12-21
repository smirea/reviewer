import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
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
const db = new Database(command === "run" ? join(cache,"state.sqlite") : ":memory:")
db.run("CREATE TABLE IF NOT EXISTS scans (pr TEXT PRIMARY KEY, stamp TEXT, until_ms INTEGER)")
db.run("CREATE TABLE IF NOT EXISTS drafts (key TEXT PRIMARY KEY, body TEXT)")
const recent = db.query("SELECT 1 FROM scans WHERE pr=? AND stamp=? AND until_ms>?")
const remember = db.query("INSERT OR REPLACE INTO scans VALUES (?, ?, ?)")
const log = (...values: unknown[]) => console.log(new Date().toISOString(), ...values)

async function publish(client: GitHub, context: Context, body: unknown) {
  const path = context.path + "/reviews"
  try {
    await ai.request(path, body)
    return ai.account
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404 && client !== ai)) throw error
    await client.request(path, body)
    return client.account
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
  for (const reviewer of reviewers) {
    const key = digest([event, reviewer.provider, reviewer.model, reviewer.options])
    if (!preview && receipts.has(key)) continue
    const draft = db.query<{body:string},[string]>("SELECT body FROM drafts WHERE key=?").get(key)
    let body
    if (draft) body = JSON.parse(draft.body)
    else {
      log("Reviewing", pr.html_url, reviewer.model, pr.head.sha)
      const result = await examine(client, context, reviewer, preview)
      if (!result) return
      body = payload(pr.head.sha, reviewer, key, result.review, result.files)
      if (preview) {
        console.log(JSON.stringify(body, null, 2))
        continue
      }
      // A GitHub outage should retry delivery without starting another model turn.
      db.run("INSERT OR REPLACE INTO drafts VALUES (?,?)",[key, JSON.stringify(body)])
    }
    const current = await client.load(repo, number)
    if (current.eligible && current.event === event && !current.receipts.has(key)) {
      const account = await publish(client, context, body)
      log("Reviewed", pr.html_url, account, reviewer.model, body.comments.length, "inline")
    } else log("Skipping stale or delivered review", pr.html_url)
    db.run("DELETE FROM drafts WHERE key=?",[key])
  }
}

const active = new Set<string>()
async function scan(client: GitHub) {
  const queue = await client.search()
  const worker = async () => {
    for (;;) {
      const candidate = queue.shift()
      if (!candidate) break
      const {repository:{nameWithOwner:repo}, number} = candidate
      const pr = `${repo}#${number}`
      const stamp = digest([candidate,reviewers])
      if (active.has(pr) || recent.get(pr,stamp,Date.now())) continue
      if (active.size >= 4) break
      active.add(pr)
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
