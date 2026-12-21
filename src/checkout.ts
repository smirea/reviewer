import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Pull } from "./review"
import { rpc } from "./t3"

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

export async function checkout(repo: string, pr: Pull, token: string) {
  const [owner, name] = repo.split("/")
  const cwd = await repository(owner, name)
  const refName = pr.head.sha
  const local = await Bun.$`git -C ${cwd} cat-file -e ${refName + "^{commit}"}`.quiet().nothrow()
  if (local.exitCode !== 0) {
    const url = `https://github.com/${owner}/${name}.git`
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64")
    // Pass auth via GIT_CONFIG_* env vars so tokens stay out of process arguments and .git/config.
    await Bun.$`git -C ${cwd} -c credential.helper= fetch --no-tags --no-write-fetch-head ${url} ${"refs/pull/" + pr.number + "/head"}`
      .env({
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
      }).quiet()
  }
  const { worktree: { path } } = await rpc<{ worktree: { path: string } }>("vcs.createWorktree", {
    cwd, refName, path: null,
  })
  const remove = () => rpc("vcs.removeWorktree", { cwd, path, force: true })
  try {
    const actual = (await Bun.$`git -C ${path} rev-parse HEAD`.text()).trim()
    if (actual !== refName) throw new Error(`Expected ${refName}, got ${actual}`)
    return { path, remove }
  } catch (error) {
    await remove()
    throw error
  }
}
