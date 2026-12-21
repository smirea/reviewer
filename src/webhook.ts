import { createHmac, timingSafeEqual } from "node:crypto"

export const ALLOWED_ACCOUNTS = new Set(["smirea", "smirea-ai"])

export function isAllowedAccount(account: string | undefined | null) {
  return !!account && ALLOWED_ACCOUNTS.has(account.toLowerCase())
}

export function verifySignature(body: string | Uint8Array, signature: string | null, secret: string) {
  if (!secret || !signature?.startsWith("sha256=")) return false
  const expected = createHmac("sha256", secret).update(body).digest("hex")
  const actual = signature.slice("sha256=".length)
  const left = Buffer.from(expected, "utf8")
  const right = Buffer.from(actual, "utf8")
  return left.length === right.length && timingSafeEqual(left, right)
}

export type WebhookAction =
  | { kind: "ping" }
  | { kind: "review", installationId: number, repo: string, number: number, account: string }
  | { kind: "sync", installationId: number, account: string }
  | { kind: "ignore", reason: string }

interface WebhookPayload {
  action?: string
  installation?: { id?: number, account?: { login?: string } }
  repository?: { full_name?: string, owner?: { login?: string } }
  sender?: { login?: string, type?: string }
  pull_request?: { number?: number, draft?: boolean, state?: string }
  issue?: { number?: number, pull_request?: unknown, state?: string }
}

const PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"])
const COMMENT_ACTIONS = new Set(["created", "edited"])
const REVIEW_ACTIONS = new Set(["submitted", "edited"])

export function parseWebhook(event: string | null, raw: unknown): WebhookAction {
  if (event === "ping") return { kind: "ping" }
  if (!event || !raw || typeof raw !== "object") return { kind: "ignore", reason: "invalid payload" }
  const payload = raw as WebhookPayload
  const installationId = payload.installation?.id
  if (!installationId) return { kind: "ignore", reason: "missing installation id" }

  if (event === "installation" || event === "installation_repositories") {
    const account = payload.installation?.account?.login
    if (!isAllowedAccount(account)) return { kind: "ignore", reason: `unallowed account ${account ?? "unknown"}` }
    if (
      (event === "installation" && payload.action === "created") ||
      (event === "installation_repositories" && payload.action === "added")
    ) {
      return { kind: "sync", installationId, account: account! }
    }
    return { kind: "ignore", reason: `${event}.${payload.action ?? "unknown"}` }
  }

  const repo = payload.repository?.full_name
  const account = payload.repository?.owner?.login ?? payload.installation?.account?.login
  if (!repo || !isAllowedAccount(account)) {
    return { kind: "ignore", reason: `unallowed repo ${repo ?? "unknown"}` }
  }

  if (event === "pull_request") {
    if (!PR_ACTIONS.has(payload.action ?? "")) return { kind: "ignore", reason: `pull_request.${payload.action}` }
    if (payload.pull_request?.draft) return { kind: "ignore", reason: "draft pull request" }
    const number = payload.pull_request?.number
    if (!number) return { kind: "ignore", reason: "missing pull request number" }
    return { kind: "review", installationId, repo, number, account: account! }
  }

  if (payload.sender?.type === "Bot") return { kind: "ignore", reason: "bot sender" }

  if (event === "issue_comment") {
    if (!COMMENT_ACTIONS.has(payload.action ?? "")) return { kind: "ignore", reason: `issue_comment.${payload.action}` }
    if (!payload.issue?.pull_request) return { kind: "ignore", reason: "not a pull request comment" }
    if (payload.issue.state && payload.issue.state !== "open") return { kind: "ignore", reason: "closed pull request" }
    const number = payload.issue.number
    if (!number) return { kind: "ignore", reason: "missing issue number" }
    return { kind: "review", installationId, repo, number, account: account! }
  }

  if (event === "pull_request_review") {
    if (!REVIEW_ACTIONS.has(payload.action ?? "")) return { kind: "ignore", reason: `pull_request_review.${payload.action}` }
    const number = payload.pull_request?.number
    if (!number) return { kind: "ignore", reason: "missing pull request number" }
    return { kind: "review", installationId, repo, number, account: account! }
  }

  if (event === "pull_request_review_comment") {
    if (!COMMENT_ACTIONS.has(payload.action ?? "")) return { kind: "ignore", reason: `pull_request_review_comment.${payload.action}` }
    const number = payload.pull_request?.number
    if (!number) return { kind: "ignore", reason: "missing pull request number" }
    return { kind: "review", installationId, repo, number, account: account! }
  }

  return { kind: "ignore", reason: `unhandled event ${event}` }
}

export function appManifest(publicUrl: string, setupToken: string) {
  const base = publicUrl.replace(/\/+$/, "")
  return {
    name: "smirea-reviewer",
    url: base,
    hook_attributes: {
      url: `${base}/webhook`,
      active: true,
    },
    redirect_url: `${base}/setup/callback?token=${encodeURIComponent(setupToken)}`,
    // Public allows installing on both smirea and smirea-ai; Reviewer ignores all other accounts.
    public: true,
    default_permissions: {
      checks: "write",
      contents: "read",
      issues: "write",
      metadata: "read",
      pull_requests: "write",
    },
    default_events: [
      "pull_request",
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
    ],
  }
}

function escapeAttr(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}

export function setupPageHtml(manifest: ReturnType<typeof appManifest>) {
  const json = escapeAttr(JSON.stringify(manifest))
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Set up Reviewer GitHub App</title>
<style>
body{max-width:560px;margin:72px auto;padding:0 20px;font:16px/1.5 ui-sans-serif,system-ui,sans-serif;color:#111;background:#fafafa}
h1{font-size:28px;margin-bottom:8px}
p{color:#444}
button{margin-top:16px;padding:12px 20px;border:0;border-radius:8px;background:#111;color:#fff;font:600 15px/1 ui-sans-serif,system-ui,sans-serif;cursor:pointer}
button:hover{background:#333}
code{background:#eee;padding:2px 6px;border-radius:4px;font-size:14px}
</style>
</head>
<body>
<h1>Create Reviewer GitHub App</h1>
<p>This registers the <code>${escapeAttr(manifest.name)}</code> GitHub App pointing webhooks at <code>${escapeAttr(manifest.hook_attributes.url)}</code>, stores the credentials locally via <code>env-manager</code>, and redirects you to install it on <code>smirea</code> and <code>smirea-ai</code>.</p>
<form method="post" action="https://github.com/settings/apps/new">
  <input type="hidden" name="manifest" value="${json}">
  <button type="submit">Create GitHub App on GitHub</button>
</form>
</body>
</html>`
}

export async function exchangeManifestCode(code: string) {
  const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "smirea-reviewer",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) {
    throw new Error(`Manifest conversion failed (${response.status}): ${(await response.text()).slice(0, 500)}`)
  }
  const data = await response.json() as {
    id: number
    slug: string
    pem: string
    webhook_secret: string
  }
  if (!data.id || !data.slug || !data.pem || !data.webhook_secret) {
    throw new Error("GitHub manifest response was missing required credentials")
  }
  return {
    id: String(data.id),
    slug: data.slug,
    privateKey: data.pem,
    webhookSecret: data.webhook_secret,
  }
}
