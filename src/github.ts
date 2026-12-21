import { discussion, type Pull, type Message } from "./review"

const api = "https://api.github.com/"

export async function login(account: string) {
  const token = (await Bun.$`gh auth token --hostname github.com --user ${account}`.text()).trim()
  if (!token) throw new Error(`No GitHub login for ${account}`)

  async function raw(pathOrUrl: string, body?: unknown) {
    const url = pathOrUrl.startsWith(api) ? pathOrUrl : api + pathOrUrl
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "smirea-reviewer",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      throw new HttpError(response.status, `${account} ${pathOrUrl} ${response.status} ${(await response.text()).slice(0, 500)}`)
    }
    return response
  }

  async function request<T>(path: string, body?: unknown): Promise<T> {
    return (await raw(path, body)).json() as Promise<T>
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
    return { path, pr, ...discussion(pr, comments, reviews.filter(r => r.submitted_at), inline) }
  }

  async function eyes(id: string) {
    const result = await request<{ errors?: { type: string, message: string }[] }>("graphql", {
      query: "mutation($id:ID!){addReaction(input:{subjectId:$id,content:EYES}){reaction{content}}}",
      variables: { id },
    })
    const error = result.errors?.[0]
    if (error) throw new HttpError(error.type === "NOT_FOUND" ? 404 : 400, error.message)
  }

  return { request, pages, search, load, account, token, eyes }
}

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type GitHub = Awaited<ReturnType<typeof login>>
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
