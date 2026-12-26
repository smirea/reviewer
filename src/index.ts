import { Database } from "bun:sqlite"
import { timingSafeEqual } from "node:crypto"
import { existsSync, mkdirSync, statSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { defaultReviewer, reviewers, selector, selectorPrompt, stage1Prompt, stage2Prompt, type Reviewer, type ReviewerId } from "../reviewers"
import env from "./env"
import { createApp, HttpError, login, readAppConfig, type AppConfig, type Context, type GitHub, type GitHubApp } from "./github"
import { examine, type ExamineHooks, type PrThreads } from "./packet"
import {
  checkOutcome,
  classificationInput,
  digest,
  inferPriorReviewers,
  isOutdated,
  needsFreshReview,
  payload,
  reviewerFromTags,
  reviewerLabel,
  seenMarker,
  stage1CheckOutcome,
  stage1Payload,
} from "./review"
import schema from "./schema.json"
import stage1Schema from "./stage1-schema.json"
import { selectReviewer } from "./t3"
import { appManifest, exchangeManifestCode, isAllowedAccount, parseWebhook, setupPageHtml, verifySignature } from "./webhook"

const MAX_CONCURRENT = 4
const SYNC_INTERVAL_MS = 15 * 60_000
// Authors push and then reply to each finding over the next seconds. Starting right away misses those replies, so wait
// until a PR has been quiet this long.
const QUIET_MS = 30_000
const [command, ...restArgs] = Bun.argv.slice(2)
const stage1Only = command === "preview" && restArgs.includes("--stage1")
const url = command === "preview" ? restArgs.find(arg => !arg.startsWith("--")) : restArgs[0]
if (!["scan", "preview", "serve", "setup"].includes(command) || (command === "preview") !== !!url) {
  throw new Error("Usage: bun src/index.ts serve | scan | preview [--stage1] <PR URL> | setup")
}
const configuredReviewers = Object.values(reviewers)
if (
  !stage1Prompt.trim() ||
  !stage2Prompt.trim() ||
  !selectorPrompt.trim() ||
  !configuredReviewers.length ||
  !(defaultReviewer in reviewers) ||
  [selector, ...configuredReviewers].some(r => !r.provider.trim() || !r.model.trim())
) {
  throw new Error("Set stage1Prompt, stage2Prompt, selectorPrompt, selector, defaultReviewer, and reviewers in reviewers.ts")
}
const unexplainedStage1 = stage1Schema.properties.verdicts.required
  .filter(point => !stage1Prompt.includes(`- ${point}:`) && !stage1Prompt.includes(`verdicts.${point}`))
const unexplainedStage2 = schema.properties.verdicts.required
  .filter(point => !stage1Prompt.includes(`- ${point}:`) && !stage2Prompt.includes(`- ${point}:`) && !stage2Prompt.includes(`verdicts.${point}`))
if (unexplainedStage1.length || unexplainedStage2.length) {
  const missing = [...new Set([...unexplainedStage1, ...unexplainedStage2])]
  throw new Error(`Schemas require verdicts the prompts in reviewers.ts never explain: ${missing.join(", ")}`)
}
if ((command === "serve" || command === "preview") && !Bun.which("t3")) {
  throw new Error("Missing t3 on PATH")
}

const root = join(import.meta.dir, "..")
const cache = join(root, ".cache")
mkdirSync(cache, { recursive: true, mode: 0o700 })
const storage = join(cache, "state.sqlite")
const existed = existsSync(storage)
const db = new Database(command === "serve" || command === "setup" ? storage : ":memory:")
db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
db.run("CREATE TABLE IF NOT EXISTS scans (pr TEXT PRIMARY KEY, stamp TEXT, until_ms INTEGER)")
db.run("CREATE TABLE IF NOT EXISTS drafts (key TEXT PRIMARY KEY, body TEXT)")
db.run("CREATE TABLE IF NOT EXISTS pr_reviewers (pr TEXT PRIMARY KEY, family TEXT NOT NULL, reason TEXT NOT NULL, reviewers TEXT NOT NULL, decided_at TEXT NOT NULL)")
db.run("CREATE TABLE IF NOT EXISTS pr_threads (pr TEXT PRIMARY KEY, picker_thread_id TEXT, stage1_lead_thread_id TEXT, stage2_lead_thread_id TEXT, updated_at TEXT NOT NULL)")
const recent = db.query("SELECT 1 FROM scans WHERE pr=? AND stamp=? AND until_ms>?")
const remember = db.query("INSERT OR REPLACE INTO scans VALUES (?, ?, ?)")
const log = (...values: unknown[]) => console.log(new Date().toISOString(), ...values)

let started = ""
if (command === "serve") {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?").get("started_at")
  if (row) started = row.value
  else {
    started = existed ? statSync(storage).birthtime.toISOString() : new Date().toISOString()
    db.run("INSERT OR IGNORE INTO meta VALUES ('started_at', ?)", [started])
  }
}

let app: GitHubApp | undefined = (() => {
  const config = readAppConfig(env)
  return config ? createApp(config) : undefined
})()

function getOrCreateSetupToken() {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?").get("setup_token")
  if (row?.value) return row.value
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex")
  db.run("INSERT OR REPLACE INTO meta VALUES ('setup_token', ?)", [token])
  return token
}

function secureEqual(a: string, b: string) {
  const left = Buffer.from(a, "utf8")
  const right = Buffer.from(b, "utf8")
  return left.length === right.length && timingSafeEqual(left, right)
}

async function persistAppConfig(config: AppConfig) {
  const localEnvPath = join(root, ".env.local")
  const b64 = Buffer.from(config.privateKey, "utf8").toString("base64")
  const updates: Record<string, string> = {
    GITHUB_APP_ID: config.id,
    GITHUB_APP_SLUG: config.slug,
    GITHUB_APP_PRIVATE_KEY_B64: b64,
    GITHUB_WEBHOOK_SECRET: config.webhookSecret,
  }
  const existing = existsSync(localEnvPath) ? await readFile(localEnvPath, "utf8") : ""
  const lines = existing ? existing.split("\n") : []
  const seen = new Set<string>()
  const next = lines.map(line => {
    const match = /^([A-Z0-9_]+)=/.exec(line)
    if (!match || !Object.hasOwn(updates, match[1])) return line
    const key = match[1]
    seen.add(key)
    const comment = line.match(/\s+#.*$/)?.[0] ?? ""
    return `${key}='${updates[key]}'${comment}`
  })
  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) next.push(`${key}='${value}'`)
  }
  await writeFile(localEnvPath, next.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 })

  const envManager = Bun.which("env-manager")
  if (envManager) {
    const upload = await Bun.$`${envManager} up`.cwd(root).quiet().nothrow()
    if (upload.exitCode !== 0) {
      console.error("env-manager up failed:", upload.stderr.toString().trim() || upload.stdout.toString().trim())
    }
  }
}

interface ReviewJob {
  installationId: number
  account: string
  repo: string
  number: number
  stamp?: string
}

const active = new Set<string>()
const activeSteers = new Map<string, () => Promise<boolean>>()
const settling = new Map<string, Timer>()
const queued = new Map<string, ReviewJob>()
const dirty = new Map<string, ReviewJob>()

function enqueueReview(job: ReviewJob) {
  const prKey = `${job.repo}#${job.number}`
  if (active.has(prKey)) {
    const steer = activeSteers.get(prKey)
    if (steer) {
      void steer()
        .then(steered => {
          if (!steered) dirty.set(prKey, job)
        })
        .catch(error => {
          console.error(new Date().toISOString(), prKey, "Steer failed; queueing follow-up:", error)
          dirty.set(prKey, job)
        })
      return
    }
    dirty.set(prKey, job)
    if (app) {
      const client = app.forInstallation(job.installationId, job.account)
      void client.load(job.repo, job.number)
        .then(context => acknowledge(client, context))
        .catch(error => console.error(new Date().toISOString(), prKey, error))
    }
    return
  }
  clearTimeout(settling.get(prKey))
  settling.set(prKey, setTimeout(() => {
    settling.delete(prKey)
    queued.set(prKey, job)
    drain()
  }, QUIET_MS))
}

function drain() {
  if (!app) return
  for (const [prKey, job] of queued) {
    if (active.size >= MAX_CONCURRENT) break
    if (active.has(prKey)) continue
    queued.delete(prKey)
    active.add(prKey)
    const client = app.forInstallation(job.installationId, job.account)
    void processPull(client, job.repo, job.number, job)
      .then(() => {
        if (job.stamp) remember.run(prKey, job.stamp, Date.now() + 30 * 60_000)
      })
      .catch(error => {
        console.error(new Date().toISOString(), prKey, error)
        if (job.stamp) remember.run(prKey, job.stamp, Date.now() + 5 * 60_000)
      })
      .finally(() => {
        activeSteers.delete(prKey)
        active.delete(prKey)
        const followUp = dirty.get(prKey)
        if (followUp) {
          dirty.delete(prKey)
          enqueueReview(followUp)
        }
        drain()
      })
  }
}

async function syncInstallation(installationId: number, account: string) {
  if (!app || !isAllowedAccount(account)) return
  const client = app.forInstallation(installationId, account)
  const candidates = await client.search()
  for (const candidate of candidates) {
    const repo = candidate.repository.nameWithOwner
    const prKey = `${repo}#${candidate.number}`
    const stamp = digest([candidate, configuredReviewers])
    if (recent.get(prKey, stamp, Date.now())) continue
    enqueueReview({ installationId, account, repo, number: candidate.number, stamp })
  }
}

async function syncAll() {
  if (!app) return
  try {
    const list = (await app.installations()).filter(i => isAllowedAccount(i.account.login))
    const results = await Promise.allSettled(list.map(i => syncInstallation(i.id, i.account.login)))
    for (const r of results) {
      if (r.status === "rejected") console.error(new Date().toISOString(), "sync failed", r.reason)
    }
  } catch (error) {
    console.error(new Date().toISOString(), "syncAll failed", error)
  }
}

async function acknowledge(client: GitHub, context: Context) {
  if (command !== "serve" || !context.eligible) return
  // GitHub stores one reaction per account, subject and emoji, including across retries.
  for (const id of [context.pr.node_id, ...context.acknowledgements(started)]) {
    try {
      await client.eyes(id)
    } catch (error) {
      console.error("Unable to react", context.pr.html_url, error)
    }
  }
}

function loadPrThreads(prUrl: string): PrThreads {
  const row = db.query<{
    picker_thread_id: string | null
    stage1_lead_thread_id: string | null
    stage2_lead_thread_id: string | null
  }, [string]>("SELECT picker_thread_id, stage1_lead_thread_id, stage2_lead_thread_id FROM pr_threads WHERE pr=?")
    .get(prUrl)
  if (!row) return {}
  return {
    pickerThreadId: row.picker_thread_id ?? undefined,
    stage1LeadThreadId: row.stage1_lead_thread_id ?? undefined,
    stage2LeadThreadId: row.stage2_lead_thread_id ?? undefined,
  }
}

function savePrThreads(prUrl: string, threads: PrThreads) {
  db.run(
    "INSERT OR REPLACE INTO pr_threads VALUES (?, ?, ?, ?, ?)",
    [
      prUrl,
      threads.pickerThreadId ?? null,
      threads.stage1LeadThreadId ?? null,
      threads.stage2LeadThreadId ?? null,
      new Date().toISOString(),
    ],
  )
}

async function resolveReviewers(
  client: GitHub,
  repo: string,
  number: number,
  context: Context,
  preview: boolean,
): Promise<{ chosen: Reviewer[], pickerThreadId?: string }> {
  if (!preview) {
    const saved = db.query<{ reviewers: string }, [string]>("SELECT reviewers FROM pr_reviewers WHERE pr=?")
      .get(context.pr.html_url)
    if (saved) return { chosen: JSON.parse(saved.reviewers) as Reviewer[] }

    const prior = inferPriorReviewers(context.priorBodies, configuredReviewers)
    if (prior) {
      db.run(
        "INSERT OR REPLACE INTO pr_reviewers VALUES (?, ?, ?, ?, ?)",
        [context.pr.html_url, "unknown", "recovered from prior review", JSON.stringify(prior), new Date().toISOString()],
      )
      return { chosen: prior }
    }
  }

  let choice: { reviewer: ReviewerId, reason: string, threadId?: string } = {
    reviewer: defaultReviewer,
    reason: "default fallback",
  }
  try {
    const commits = await client.commits(repo, number).catch(() => [])
    const tagged = reviewerFromTags(commits)
    const pickerTitle = `${repo} #${number}${preview ? " · preview" : ""}`
    choice = tagged
      ? { reviewer: tagged, reason: "every commit is tagged with the same model family" }
      : await selectReviewer(pickerTitle, classificationInput(context.pr, commits, context.messages), preview)
  } catch (error) {
    console.error(new Date().toISOString(), "Reviewer selection failed, using default:", error)
  }
  const selected = [reviewers[choice.reviewer]]
  log(
    "Selected reviewer",
    context.pr.html_url,
    `${choice.reviewer} (${reviewerLabel(selected[0])})`,
    `— ${choice.reason}`,
  )
  if (!preview) {
    db.run(
      "INSERT OR REPLACE INTO pr_reviewers VALUES (?, ?, ?, ?, ?)",
      [context.pr.html_url, choice.reviewer, choice.reason, JSON.stringify(selected), new Date().toISOString()],
    )
    if (choice.threadId) {
      savePrThreads(context.pr.html_url, { ...loadPrThreads(context.pr.html_url), pickerThreadId: choice.threadId })
    }
  }
  return { chosen: selected, pickerThreadId: choice.threadId }
}

type SavedDraft = {
  body: ReturnType<typeof payload> | ReturnType<typeof stage1Payload>
  outcome: ReturnType<typeof checkOutcome>
}

async function processPull(client: GitHub, repo: string, number: number, job?: ReviewJob) {
  const prKey = `${repo}#${number}`
  const context = await client.load(repo, number)
  const { pr, eligible, event, receipts } = context
  if (command === "scan") {
    console.log(eligible ? "eligible" : "skipped", pr.html_url)
    return
  }
  const preview = command === "preview"
  if (!eligible && !preview) return
  let acknowledged = false
  const ensureAcknowledged = async () => {
    if (!acknowledged) await acknowledge(client, context)
    acknowledged = true
  }
  // Acknowledge right away if this is a brand-new PR before running the initial source classifier.
  if (!preview && !receipts.size) await ensureAcknowledged()
  const { chosen, pickerThreadId: selectedPickerThreadId } = await resolveReviewers(client, repo, number, context, preview)
  for (const reviewer of chosen) {
    let targetContext = context
    let key = digest([event, reviewer])
    if (!preview && receipts.has(key)) continue
    const label = reviewerLabel(reviewer)
    const draftRow = db.query<{ body: string }, [string]>("SELECT body FROM drafts WHERE key=?").get(key)
    let body: SavedDraft["body"]
    let outcome: SavedDraft["outcome"]
    let stage: "stage1" | "stage2" | undefined
    let checkId: number | undefined
    let checkSha = pr.head.sha
    let pendingCheck: Promise<unknown> = Promise.resolve()
    if (draftRow) {
      const parsed = JSON.parse(draftRow.body) as SavedDraft | ReturnType<typeof payload>
      if ("outcome" in parsed && "body" in parsed) {
        body = parsed.body
        outcome = parsed.outcome
      } else {
        body = parsed
        outcome = checkOutcome(body.event, body.comments.length, reviewer)
      }
    } else {
      log("Reviewing", pr.html_url, reviewer.model, pr.head.sha, stage1Only ? "(stage1 preview)" : "")
      if (!preview) {
        checkId = await client.startCheck(
          repo,
          checkSha,
          `Reviewing · ${label}`,
          `Reviewing commit \`${checkSha.slice(0, 7)}\` with ${label}.`,
        )
      }
      let result
      const threads = preview
        ? (selectedPickerThreadId ? { pickerThreadId: selectedPickerThreadId } : {})
        : loadPrThreads(pr.html_url)
      try {
        const hooks: ExamineHooks = {
          onStart: ensureAcknowledged,
          onStage: async (stage, round) => {
            log(stage === "stage1" ? `Stage 1 (round ${round ?? 1})` : "Stage 2", pr.html_url, reviewer.model)
          },
          onThreads: nextThreads => {
            if (!preview) savePrThreads(pr.html_url, nextThreads)
          },
          onAcknowledge: nextContext => acknowledge(client, nextContext),
          onRegisterSteer: preview ? undefined : notify => activeSteers.set(prKey, notify),
          onSteered: (nextContext, kind) => {
            log("Steered", nextContext.pr.html_url, reviewer.model, kind)
            if (!preview && nextContext.pr.head.sha !== checkSha) {
              const targetSha = nextContext.pr.head.sha
              checkSha = targetSha
              pendingCheck = pendingCheck.then(async () => {
                const prevId = checkId
                checkId = undefined
                await client.finishCheck(
                  repo,
                  prevId,
                  "neutral",
                  `Superseded by ${targetSha.slice(0, 7)}`,
                  `Review steered onto newer commit \`${targetSha.slice(0, 7)}\`.`,
                )
                const nextId = await client.startCheck(
                  repo,
                  targetSha,
                  `Reviewing · ${label}`,
                  `Reviewing commit \`${targetSha.slice(0, 7)}\` with ${label}.`,
                )
                if (checkSha === targetSha) checkId = nextId
              })
            }
          },
        }
        result = await examine(client, repo, context, reviewer, preview, hooks, { stage1Only, threads })
        // Start from the PR as it is now, unless a new commit already outdated this review.
        const latest = result.stage === "stage2" && needsFreshReview(result.review, result.files, context.stage2Bodies)
          ? await client.load(repo, number)
          : undefined
        if (result.stage === "stage2" && latest && !isOutdated("stage2", result.context, latest)) {
          log("Ready to approve after fixes; starting a fresh review", pr.html_url)
          const { answers } = result.review
          const freshResult = await examine(client, repo, latest, reviewer, preview, hooks, {
            fresh: true,
            threads: preview ? threads : loadPrThreads(pr.html_url),
          })
          if (freshResult.stage === "stage2") {
            freshResult.review.answers.unshift(...answers)
            result = freshResult
          }
        }
      } catch (error) {
        await pendingCheck
        await client.finishCheck(
          repo,
          checkId,
          "failure",
          `Review failed · ${label}`,
          error instanceof Error ? error.message : String(error),
        )
        throw error
      } finally {
        activeSteers.delete(prKey)
      }
      await pendingCheck
      stage = result.stage
      targetContext = result.context
      key = digest([targetContext.event, reviewer])
      if (result.stage === "stage1") {
        body = stage1Payload(
          targetContext.pr.head.sha,
          reviewer,
          key,
          result.stage1,
          result.round,
          targetContext.hasNewDiscussion,
        )
        outcome = stage1CheckOutcome(
          result.stage1.highLevelFindings.length,
          reviewer,
          result.round,
          result.stage1.escalate,
        )
        if (preview) {
          console.log(JSON.stringify({ stage: "stage1", stage1: result.stage1, payload: body }, null, 2))
          continue
        }
      } else {
        const findingCount = (result.review.highLevelFindings?.length ?? 0) + result.review.findings.length
        body = payload(
          targetContext.pr.head.sha,
          reviewer,
          key,
          result.review,
          result.files,
          targetContext.hasNewDiscussion,
          result.screenshots,
          result.second,
        )
        outcome = checkOutcome(body.event, findingCount, reviewer)
        if (preview) {
          console.log(JSON.stringify(body, null, 2))
          continue
        }
      }
      body.body += seenMarker(targetContext.human)
      // A GitHub outage should retry delivery without starting another model turn.
      db.run("INSERT OR REPLACE INTO drafts VALUES (?, ?)", [key, JSON.stringify({ body, outcome } satisfies SavedDraft)])
    }
    const current = await client.load(repo, number)
    if (current.eligible && !isOutdated(stage, targetContext, current) && !current.receipts.has(key)) {
      try {
        const posted = await client.request<{ html_url?: string }>(targetContext.path + "/reviews", body)
        log("Reviewed", targetContext.pr.html_url, app?.botLogin ?? client.account, reviewer.model, body.event, body.comments.length, "inline")
        if (!checkId || checkSha !== targetContext.pr.head.sha) {
          checkId = await client.startCheck(repo, targetContext.pr.head.sha, outcome.title, outcome.summary)
        }
        await client.finishCheck(repo, checkId, outcome.conclusion, outcome.title, outcome.summary, posted.html_url)
        if (job && current.event !== targetContext.event) {
          log("Newer comments arrived during the review; queueing follow-up", targetContext.pr.html_url)
          dirty.set(prKey, job)
        }
      } catch (error) {
        if (error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 429) {
          db.run("DELETE FROM drafts WHERE key=?", [key])
        }
        await client.finishCheck(
          repo,
          checkId,
          "failure",
          `Review delivery failed · ${label}`,
          error instanceof Error ? error.message : String(error),
        )
        throw error
      }
    } else {
      log("Skipping stale or delivered review", targetContext.pr.html_url)
      await client.finishCheck(
        repo,
        checkId,
        "neutral",
        `Superseded · ${label}`,
        "Newer PR activity arrived before delivery.",
      )
      if (job && current.eligible && current.event !== targetContext.event) dirty.set(prKey, job)
    }
    db.run("DELETE FROM drafts WHERE key=?", [key])
  }
}

if (command === "setup") {
  if (app) {
    console.log(`GitHub App already configured: ${app.slug} (id ${app.config.id})`)
    console.log(`Install URL: https://github.com/apps/${app.slug}/installations/new`)
  } else {
    const token = getOrCreateSetupToken()
    console.log(`Open this URL to create and connect the GitHub App:\n${env.PUBLIC_URL.replace(/\/+$/, "")}/setup?token=${token}`)
  }
} else if (command === "preview") {
  const match = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/i.exec(url!)
  if (!match) throw new Error("Expected a GitHub PR URL (https://github.com/owner/repo/pull/123)")
  const repo = `${match[1]}/${match[2]}`
  let client: GitHub | undefined
  if (app) {
    try {
      client = await app.forRepo(repo)
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error
    }
  }
  if (!client) {
    if (!Bun.which("gh")) throw new Error("Missing gh on PATH for preview fallback")
    client = await login(match[1].toLowerCase() === "smirea-ai" ? "smirea-ai" : "smirea", app?.slug)
  }
  await processPull(client, repo, Number(match[3]))
} else if (command === "scan") {
  if (!app) throw new Error("GitHub App not configured yet. Start the service and run `bun run setup`.")
  const list = (await app.installations()).filter(i => isAllowedAccount(i.account.login))
  if (!list.length) console.log(`No allowed installations yet. Install at https://github.com/apps/${app.slug}/installations/new`)
  await Promise.all(list.map(async inst => {
    const client = app!.forInstallation(inst.id, inst.account.login)
    const candidates = await client.search()
    await Promise.all(candidates.map(c => processPull(client, c.repository.nameWithOwner, c.number)))
  }))
} else {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: env.PORT,
    async fetch(req) {
      const reqUrl = new URL(req.url)

      if (req.method === "GET" && reqUrl.pathname === "/health") {
        return Response.json({
          ok: true,
          configured: !!app,
          app: app?.slug ?? null,
          active: active.size,
          queued: queued.size + settling.size,
        })
      }

      if (req.method === "GET" && reqUrl.pathname === "/setup") {
        if (app) return new Response("Already configured", { status: 404 })
        const expected = getOrCreateSetupToken()
        const provided = reqUrl.searchParams.get("token") ?? ""
        if (!secureEqual(provided, expected)) return new Response("Invalid setup token", { status: 403 })
        return new Response(setupPageHtml(appManifest(env.PUBLIC_URL, expected)), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        })
      }

      if (req.method === "GET" && reqUrl.pathname === "/setup/callback") {
        if (app) return new Response("Already configured", { status: 404 })
        const expected = getOrCreateSetupToken()
        const provided = reqUrl.searchParams.get("token") ?? ""
        const code = reqUrl.searchParams.get("code") ?? ""
        if (!secureEqual(provided, expected)) return new Response("Invalid setup token", { status: 403 })
        if (!code) return new Response("Missing code", { status: 400 })
        try {
          const creds = await exchangeManifestCode(code)
          await persistAppConfig(creds)
          db.run("DELETE FROM meta WHERE key='setup_token'")
          app = createApp(creds)
          log("Configured GitHub App", creds.slug, "id", creds.id)
          return Response.redirect(`https://github.com/apps/${creds.slug}/installations/new`, 302)
        } catch (error) {
          console.error(new Date().toISOString(), "setup callback failed", error)
          return new Response(`Setup failed: ${error instanceof Error ? error.message : String(error)}`, { status: 500 })
        }
      }

      if (req.method === "POST" && reqUrl.pathname === "/webhook") {
        if (!app) return Response.json({ error: "GitHub App not configured" }, { status: 503 })
        const raw = new Uint8Array(await req.arrayBuffer())
        const sig = req.headers.get("x-hub-signature-256")
        if (!verifySignature(raw, sig, app.config.webhookSecret)) {
          return Response.json({ error: "Invalid signature" }, { status: 401 })
        }
        let body: unknown
        try {
          body = JSON.parse(new TextDecoder().decode(raw))
        } catch {
          return Response.json({ error: "Invalid JSON" }, { status: 400 })
        }
        const event = req.headers.get("x-github-event")
        const action = parseWebhook(event, body)
        if (action.kind === "ping") {
          log("Webhook ping received")
          return Response.json({ ok: true })
        }
        if (action.kind === "ignore") {
          return Response.json({ ok: true, ignored: action.reason })
        }
        if (action.kind === "sync") {
          log("Webhook sync", action.account, "installation", action.installationId)
          void syncInstallation(action.installationId, action.account)
          return Response.json({ ok: true, syncing: action.account }, { status: 202 })
        }
        log("Webhook", event, `${action.repo}#${action.number}`)
        enqueueReview({
          installationId: action.installationId,
          account: action.account,
          repo: action.repo,
          number: action.number,
        })
        return Response.json({ ok: true, queued: `${action.repo}#${action.number}` }, { status: 202 })
      }

      return Response.json({ error: "Not found" }, { status: 404 })
    },
  })

  log(`Reviewer listening on http://${server.hostname}:${server.port} (${env.PUBLIC_URL})`)
  if (app) {
    log("GitHub App active:", app.slug)
    void syncAll()
  } else {
    const token = getOrCreateSetupToken()
    log(`GitHub App not configured yet. Open: ${env.PUBLIC_URL.replace(/\/+$/, "")}/setup?token=${token}`)
  }

  const syncTimer = setInterval(() => void syncAll(), SYNC_INTERVAL_MS)
  const shutdown = () => {
    clearInterval(syncTimer)
    server.stop()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}
