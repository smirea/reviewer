import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { trusted, type Pull } from "./review"

async function repository(owner: string, name: string) {
  const home = homedir()
  const repo = `${owner}/${name}`.toLowerCase()
  for (const path of [join(home, "code", name), join(home, "code", owner, name)]) {
    if (!existsSync(join(path, ".git"))) continue
    const origin = await Bun.$`git -C ${path} remote get-url origin`.quiet().nothrow()
    const remote = origin.text().trim().replace(/\.git$/, "").replace(/^ssh:\/\//, "").toLowerCase()
    if (remote === `git@github.com:${repo}` || remote === `git@github.com/${repo}` || remote === `https://github.com/${repo}`) {
      return path
    }
  }
  // Cache Git objects under ~/Library/Caches/reviewer when no local clone exists.
  const path = join(home, "Library/Caches/reviewer", owner, name)
  if (!existsSync(join(path, ".git"))) await Bun.$`git init -q ${path}`
  return path
}

async function ensureCommit(cwd: string, owner: string, name: string, prNumber: number, sha: string, token: string) {
  const local = await Bun.$`git -C ${cwd} cat-file -e ${sha + "^{commit}"}`.quiet().nothrow()
  if (local.exitCode === 0) return
  const url = `https://github.com/${owner}/${name}.git`
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64")
  // Pass auth via GIT_CONFIG_* env vars so tokens stay out of process arguments and .git/config.
  await Bun.$`git -C ${cwd} -c credential.helper= fetch --no-tags --no-write-fetch-head ${url} ${"refs/pull/" + prNumber + "/head"}`
    .env({
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    }).quiet()
}

export async function checkout(repo: string, pr: Pull, token: string) {
  const [owner, name] = repo.split("/")
  const cwd = await repository(owner, name)
  const refName = pr.head.sha
  await ensureCommit(cwd, owner, name, pr.number, refName, token)
  // A short name with no SHA in it: reviewers "corrected" T3's cut-off SHA names to the full SHA and missed every file.
  const path = join(homedir(), ".t3/worktrees", name, `pr-${pr.number}-${crypto.randomUUID().slice(0, 8)}`)
  await Bun.$`git -C ${cwd} worktree add --detach ${path} ${refName}`.quiet()
  // Install dependencies and local env files while the reviewer reads the diff. Setup runs the PR's own
  // scripts, so an outside contributor's PR is left alone.
  const setup = trusted(pr.author_association) && Bun.which("agent-t3-worktree")
    ? Bun.$`agent-t3-worktree setup`.cwd(path).quiet().nothrow().then(result => {
      if (result.exitCode) console.error("Worktree setup failed", path, result.stderr.toString().trim().slice(-500))
    })
    : undefined
  const remove = async () => {
    await setup
    // A failed cleanup must not throw away a finished review.
    if (existsSync(path) && Bun.which("agent-t3-worktree")) {
      const settled = await Bun.$`agent-t3-worktree settle`.cwd(path).quiet().nothrow()
      if (settled.exitCode) console.error("Worktree settle failed", path, settled.stderr.toString().trim().slice(-500))
    }
    if (Bun.which("agent-simulator")) {
      const sim = await Bun.$`agent-simulator remove ${path}`.quiet().nothrow()
      if (sim.exitCode) console.error("Simulator removal failed", path, sim.stderr.toString().trim().slice(-500))
    }
    const removed = await Bun.$`git -C ${cwd} worktree remove --force ${path}`.quiet().nothrow()
    if (removed.exitCode) console.error("Worktree removal failed", path, removed.stderr.toString().trim())
  }
  const update = async (sha: string, freshToken: string) => {
    await ensureCommit(cwd, owner, name, pr.number, sha, freshToken)
    await Bun.$`git -C ${path} checkout --detach --force ${sha}`.quiet()
    const actual = (await Bun.$`git -C ${path} rev-parse HEAD`.text()).trim()
    if (actual !== sha) throw new Error(`Expected ${sha}, got ${actual}`)
  }
  try {
    const actual = (await Bun.$`git -C ${path} rev-parse HEAD`.text()).trim()
    if (actual !== refName) throw new Error(`Expected ${refName}, got ${actual}`)
    return { path, update, remove, prepared: !!setup }
  } catch (error) {
    await remove()
    throw error
  }
}
