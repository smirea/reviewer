import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { reviewers, prompt } from "../reviewers"
import { HttpError, login, type Context, type GitHub } from "./github"
import { examine } from "./packet"
import { digest, payload } from "./review"

const MAX_CONCURRENT = 4
const [command, url] = Bun.argv.slice(2)
if (!["scan", "preview", "run"].includes(command) || (command === "preview") !== !!url) {
  throw new Error("Usage: bun src/index.ts scan | preview <PR URL> | run")
}
if (!prompt.trim() || !reviewers.length || reviewers.some(r => !r.provider.trim() || !r.model.trim())) {
  throw new Error("Set a prompt and at least one provider and model in reviewers.ts")
}
for (const tool of ["t3", "gh"]) if (!Bun.which(tool)) throw new Error(`Missing ${tool} on PATH`)

const cache = join(import.meta.dir, "../.cache")
mkdirSync(cache, { recursive: true, mode: 0o700 })
const storage = join(cache, "state.sqlite")
const existed = existsSync(storage)
const db = new Database(command === "run" ? storage : ":memory:")
db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
db.run("CREATE TABLE IF NOT EXISTS scans (pr TEXT PRIMARY KEY, stamp TEXT, until_ms INTEGER)")
db.run("CREATE TABLE IF NOT EXISTS drafts (key TEXT PRIMARY KEY, body TEXT)")
const recent = db.query("SELECT 1 FROM scans WHERE pr=? AND stamp=? AND until_ms>?")
const remember = db.query("INSERT OR REPLACE INTO scans VALUES (?, ?, ?)")
const log = (...values: unknown[]) => console.log(new Date().toISOString(), ...values)

let started = ""
if (command === "run") {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?").get("started_at")
  if (row) started = row.value
  else {
    started = existed ? statSync(storage).birthtime.toISOString() : new Date().toISOString()
    db.run("INSERT OR IGNORE INTO meta VALUES ('started_at', ?)", [started])
  }
}

if (command === "preview") {
  const match = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/i.exec(url)
  if (!match) throw new Error("Expected a GitHub PR URL (https://github.com/owner/repo/pull/123)")
  const repo = `${match[1]}/${match[2]}`
  const client = await login(match[1].toLowerCase() === "smirea-ai" ? "smirea-ai" : "smirea")
  await processPull(client, client, repo, Number(match[3]))
} else {
  const [owner, ai] = await Promise.all([login("smirea"), login("smirea-ai")])
  const accounts = [owner, ai]

  if (command === "scan") {
    await Promise.all(accounts.map(async client => {
      const candidates = await client.search()
      await Promise.all(candidates.map(c => processPull(client, ai, c.repository.nameWithOwner, c.number)))
    }))
  } else {
    const active = new Map<string, { stamp: string, promise: Promise<void> }>()
    const poll = async () => {
      const results = await Promise.allSettled(accounts.map(async client => {
        for (const candidate of await client.search()) {
          const repo = candidate.repository.nameWithOwner
          const pr = `${repo}#${candidate.number}`
          const stamp = digest([candidate, reviewers])
          const running = active.get(pr)
          if (running) {
            if (running.stamp !== stamp) {
              running.stamp = stamp
              await client.load(repo, candidate.number)
                .then(context => acknowledge(client, ai, context))
                .catch(error => console.error(new Date().toISOString(), pr, error))
            }
            continue
          }
          if (recent.get(pr, stamp, Date.now())) continue
          if (active.size >= MAX_CONCURRENT) break
          const promise = processPull(client, ai, repo, candidate.number)
            .then(() => { remember.run(pr, stamp, Date.now() + 30 * 60_000) })
            .catch(error => {
              console.error(new Date().toISOString(), pr, error)
              remember.run(pr, stamp, Date.now() + 5 * 60_000)
              process.exitCode = 1
            })
            .finally(() => { active.delete(pr) })
          active.set(pr, { stamp, promise })
        }
      }))
      for (const r of results) {
        if (r.status === "rejected") {
          console.error(r.reason)
          process.exitCode = 1
        }
      }
    }

    // launchd skips ticks during a long review. Keep polling every minute until active jobs finish.
    await poll()
    while (active.size > 0) {
      let timer: ReturnType<typeof setTimeout>
      await Promise.race([
        ...Array.from(active.values(), a => a.promise),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 60_000) }),
      ])
      clearTimeout(timer!)
      await poll()
    }
  }
}

async function asReviewer(client: GitHub, ai: GitHub, send: (account: GitHub) => Promise<unknown>) {
  try {
    await send(ai)
    return ai.account
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404 && client !== ai)) throw error
    await send(client)
    return client.account
  }
}

async function acknowledge(client: GitHub, ai: GitHub, context: Context) {
  if (command !== "run" || !context.eligible) return
  // GitHub stores one reaction per account, subject and emoji, including across retries.
  for (const id of [context.pr.node_id, ...context.acknowledgements(started)]) {
    try {
      await asReviewer(client, ai, sender => sender.eyes(id))
    } catch (error) {
      console.error("Unable to react", context.pr.html_url, error)
    }
  }
}

async function processPull(client: GitHub, ai: GitHub, repo: string, number: number) {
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
    const draft = db.query<{ body: string }, [string]>("SELECT body FROM drafts WHERE key=?").get(key)
    let body
    if (draft) body = JSON.parse(draft.body)
    else {
      log("Reviewing", pr.html_url, reviewer.model, pr.head.sha)
      const result = await examine(client, repo, context, reviewer, preview, async () => {
        if (!acknowledged) await acknowledge(client, ai, context)
        acknowledged = true
      })
      body = payload(pr.head.sha, reviewer, key, result.review, result.files, context.hasNewDiscussion)
      if (preview) {
        console.log(JSON.stringify(body, null, 2))
        continue
      }
      // A GitHub outage should retry delivery without starting another model turn.
      db.run("INSERT OR REPLACE INTO drafts VALUES (?, ?)", [key, JSON.stringify(body)])
    }
    const current = await client.load(repo, number)
    if (current.eligible && current.event === event && !current.receipts.has(key)) {
      try {
        const account = await asReviewer(client, ai, sender => sender.request(context.path + "/reviews", body))
        log("Reviewed", pr.html_url, account, reviewer.model, body.comments.length, "inline")
      } catch (error) {
        if (error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 429) {
          db.run("DELETE FROM drafts WHERE key=?", [key])
        }
        throw error
      }
    } else log("Skipping stale or delivered review", pr.html_url)
    db.run("DELETE FROM drafts WHERE key=?", [key])
  }
}
