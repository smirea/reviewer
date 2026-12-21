import { createSign } from "node:crypto"
import { readFile } from "node:fs/promises"
import { basename, extname } from "node:path"
import { discussion, type Commit, type Message, type Pull } from "./review"

const api = "https://api.github.com/"
const ASSET_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
}
const MAX_ASSET_BYTES = 10 * 1024 * 1024

export interface AppConfig {
  id: string
  slug: string
  privateKey: string
  webhookSecret: string
}

export interface RawAppEnv {
  GITHUB_APP_ID?: string
  GITHUB_APP_SLUG?: string
  GITHUB_APP_PRIVATE_KEY_B64?: string
  GITHUB_WEBHOOK_SECRET?: string
}

export function readAppConfig(values: RawAppEnv): AppConfig | undefined {
  const entries = [
    ["GITHUB_APP_ID", values.GITHUB_APP_ID],
    ["GITHUB_APP_SLUG", values.GITHUB_APP_SLUG],
    ["GITHUB_APP_PRIVATE_KEY_B64", values.GITHUB_APP_PRIVATE_KEY_B64],
    ["GITHUB_WEBHOOK_SECRET", values.GITHUB_WEBHOOK_SECRET],
  ] as const
  const present = entries.filter(([, value]) => !!value?.trim())
  if (present.length === 0) return undefined
  if (present.length < entries.length) {
    const missing = entries.filter(([, value]) => !value?.trim()).map(([key]) => key)
    throw new Error(`Incomplete GitHub App configuration; missing: ${missing.join(", ")}`)
  }
  const privateKey = Buffer.from(values.GITHUB_APP_PRIVATE_KEY_B64!.trim(), "base64").toString("utf8")
  if (!privateKey.includes("PRIVATE KEY")) {
    throw new Error("GITHUB_APP_PRIVATE_KEY_B64 did not decode to a PEM private key")
  }
  return {
    id: values.GITHUB_APP_ID!.trim(),
    slug: values.GITHUB_APP_SLUG!.trim(),
    privateKey,
    webhookSecret: values.GITHUB_WEBHOOK_SECRET!.trim(),
  }
}

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function base64url(input: string | Buffer) {
  return Buffer.from(input).toString("base64url")
}

function createJwt(appId: string, privateKey: string) {
  const now = Math.floor(Date.now() / 1000)
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }))
  const signingInput = `${header}.${payload}`
  const signature = createSign("RSA-SHA256").update(signingInput).sign(privateKey).toString("base64url")
  return `${signingInput}.${signature}`
}

async function githubFetch(label: string, token: string, pathOrUrl: string, body?: unknown, method?: string) {
  const url = pathOrUrl.startsWith(api) ? pathOrUrl : api + pathOrUrl
  const response = await fetch(url, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "smirea-reviewer",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) {
    throw new HttpError(response.status, `${label} ${pathOrUrl} ${response.status} ${(await response.text()).slice(0, 500)}`)
  }
  return response
}

function makeClient(account: string, getToken: () => Promise<string>, appSlug?: string) {
  async function raw(pathOrUrl: string, body?: unknown, method?: string) {
    return githubFetch(account, await getToken(), pathOrUrl, body, method)
  }

  async function request<T>(path: string, body?: unknown, method?: string): Promise<T> {
    return (await raw(path, body, method)).json() as Promise<T>
  }

  async function pages<T>(path: string) {
    const rows: T[] = []
    let next: string | undefined = `${path}?per_page=100`
    while (next) {
      const response = await raw(next)
      rows.push(...await response.json() as T[])
      const link = response.headers.get("link") ?? ""
      const match = /<([^>]+)>;\s*rel="next"/.exec(link)
      next = match?.[1]?.startsWith(api) ? match[1] : undefined
    }
    return rows
  }

  async function search() {
    const prs: Candidate[] = []
    let cursor: string | null = null
    do {
      const result: Search = await request("graphql", {
        query: `query($q: String!, $cursor: String) {
          search(query:$q, type:ISSUE, first:100, after:$cursor) {
            pageInfo { endCursor hasNextPage }
            nodes { ... on PullRequest {
              number repository { nameWithOwner } headRefOid updatedAt
              comments { totalCount } reviews { totalCount } reviewThreads { totalCount }
            } }
          }
        }`,
        variables: { q: `is:pr is:open draft:false archived:false user:${account}`, cursor },
      })
      if (result.errors) throw new Error(JSON.stringify(result.errors))
      const { pageInfo, nodes } = result.data.search
      prs.push(...nodes)
      cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null
    } while (cursor)
    return prs
  }

  async function load(repo: string, number: number) {
    const path = `repos/${repo}/pulls/${number}`
    const [pr, comments, reviews, inline] = await Promise.all([
      request<Pull>(path),
      pages<Message>(`repos/${repo}/issues/${number}/comments`),
      pages<Message>(path + "/reviews"),
      pages<Message>(path + "/comments"),
    ])
    return { path, pr, ...discussion(pr, comments, reviews.filter(r => r.submitted_at), inline, appSlug) }
  }

  async function commits(repo: string, number: number) {
    return pages<Commit>(`repos/${repo}/pulls/${number}/commits`)
  }

  async function eyes(id: string) {
    const result = await request<{ errors?: { type: string, message: string }[] }>("graphql", {
      query: "mutation($id:ID!){addReaction(input:{subjectId:$id,content:EYES}){reaction{content}}}",
      variables: { id },
    })
    const error = result.errors?.[0]
    if (error) throw new HttpError(error.type === "NOT_FOUND" ? 404 : 400, error.message)
  }

  async function startCheck(repo: string, sha: string, title: string, summary: string): Promise<number | undefined> {
    try {
      const created = await request<{ id: number }>(`repos/${repo}/check-runs`, {
        name: "Reviewer",
        head_sha: sha,
        status: "in_progress",
        started_at: new Date().toISOString(),
        output: { title, summary },
      })
      return created.id
    } catch (error) {
      // Allow reviews to proceed if the installation hasn't granted checks: write yet.
      if (error instanceof HttpError && error.status === 403) {
        console.error("Skipping check run (grant checks: write on the GitHub App):", repo)
        return undefined
      }
      console.error("Unable to create check run", repo, sha, error)
      return undefined
    }
  }

  async function finishCheck(
    repo: string,
    checkId: number | undefined,
    conclusion: "success" | "action_required" | "failure" | "neutral",
    title: string,
    summary: string,
    detailsUrl?: string,
  ) {
    if (!checkId) return
    try {
      await request(`repos/${repo}/check-runs/${checkId}`, {
        status: "completed",
        completed_at: new Date().toISOString(),
        conclusion,
        ...(detailsUrl ? { details_url: detailsUrl } : {}),
        output: { title, summary },
      }, "PATCH")
    } catch (error) {
      console.error("Unable to update check run", repo, checkId, error)
    }
  }

  return { request, pages, search, load, commits, account, getToken, eyes, startCheck, finishCheck }
}

export interface Installation {
  id: number
  account: { login: string, type: string }
}

export function createApp(config: AppConfig) {
  const tokenCache = new Map<number, { token: string, expiresAt: number }>()
  const pendingTokens = new Map<number, Promise<string>>()
  const repoInstallations = new Map<string, Installation>()

  async function appRaw(pathOrUrl: string, body?: unknown) {
    return githubFetch(`app:${config.slug}`, createJwt(config.id, config.privateKey), pathOrUrl, body)
  }

  async function appRequest<T>(path: string, body?: unknown): Promise<T> {
    return (await appRaw(path, body)).json() as Promise<T>
  }

  async function installations(): Promise<Installation[]> {
    const rows: Installation[] = []
    let next: string | undefined = "app/installations?per_page=100"
    while (next) {
      const response = await appRaw(next)
      rows.push(...await response.json() as Installation[])
      const link = response.headers.get("link") ?? ""
      const match = /<([^>]+)>;\s*rel="next"/.exec(link)
      next = match?.[1]?.startsWith(api) ? match[1] : undefined
    }
    return rows
  }

  async function installationToken(installationId: number) {
    const cached = tokenCache.get(installationId)
    if (cached && Date.now() < cached.expiresAt - 5 * 60_000) return cached.token
    let pending = pendingTokens.get(installationId)
    if (!pending) {
      pending = (async () => {
        const res = await appRequest<{ token: string, expires_at: string }>(
          `app/installations/${installationId}/access_tokens`,
          {},
        )
        tokenCache.set(installationId, { token: res.token, expiresAt: Date.parse(res.expires_at) })
        return res.token
      })().finally(() => { pendingTokens.delete(installationId) })
      pendingTokens.set(installationId, pending)
    }
    return pending
  }

  function forInstallation(installationId: number, account: string) {
    return makeClient(account, () => installationToken(installationId), config.slug)
  }

  async function forRepo(repo: string) {
    let installation = repoInstallations.get(repo)
    if (!installation) {
      installation = await appRequest<Installation>(`repos/${repo}/installation`)
      repoInstallations.set(repo, installation)
    }
    return forInstallation(installation.id, installation.account.login)
  }

  return {
    config,
    slug: config.slug,
    botLogin: `${config.slug}[bot]`,
    installations,
    forInstallation,
    forRepo,
  }
}

export async function login(account: string, appSlug?: string) {
  const token = (await Bun.$`gh auth token --hostname github.com --user ${account}`.text()).trim()
  if (!token) throw new Error(`No GitHub login for ${account}`)
  return makeClient(account, async () => token, appSlug)
}

// GitHub's user-attachments endpoint only accepts first-party OAuth tokens (like gh CLI's), not
// third-party GitHub App installation tokens. Uploaded assets are scoped to repository_id so any
// comment or bot review on that repo renders them inline.
export async function uploadAsset(repo: string, repoId: number, filePath: string): Promise<string> {
  const mime = ASSET_MIME[extname(filePath).toLowerCase()]
  if (!mime) throw new Error(`Unsupported screenshot type: ${filePath}`)
  const bytes = await readFile(filePath)
  if (!bytes.length || bytes.length > MAX_ASSET_BYTES) {
    throw new Error(`Screenshot ${filePath} has invalid size (${bytes.length} bytes)`)
  }

  const owner = repo.split("/")[0]?.toLowerCase()
  const accounts = [...new Set([owner, "smirea", "smirea-ai"].filter((a): a is string => !!a))]
  const url = new URL("https://uploads.github.com/user-attachments/assets")
  url.searchParams.set("name", basename(filePath))
  url.searchParams.set("content_type", mime)
  url.searchParams.set("repository_id", String(repoId))

  let lastError = "No gh account token could upload asset"
  for (const account of accounts) {
    const auth = await Bun.$`gh auth token --hostname github.com --user ${account}`.quiet().nothrow()
    const token = auth.exitCode === 0 ? auth.text().trim() : ""
    if (!token) continue
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/octet-stream",
        "User-Agent": "smirea-reviewer",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: bytes,
      signal: AbortSignal.timeout(30_000),
    })
    if (response.ok) {
      const data = await response.json() as { url?: string }
      if (data.url) return data.url
      lastError = "Upload succeeded without returning an asset URL"
      continue
    }
    lastError = `${account} upload ${response.status} ${(await response.text()).slice(0, 200)}`
  }
  throw new Error(`Failed to upload ${basename(filePath)} for ${repo}: ${lastError}`)
}

export type GitHubApp = ReturnType<typeof createApp>
export type GitHub = ReturnType<typeof makeClient>
export type Context = Awaited<ReturnType<GitHub["load"]>>
interface Candidate {
  number: number
  repository: { nameWithOwner: string }
  headRefOid: string
  updatedAt: string
}
interface Search {
  errors?: unknown
  data: { search: { pageInfo: { endCursor: string | null, hasNextPage: boolean }, nodes: Candidate[] } }
}
