import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Pull } from "./review"
import { rpc } from "./t3"

async function repository(owner: string, name: string) {
  const home = homedir()
  for (const path of [join(home, "code", name), join(home, "code", owner, name)]) {
    if (!existsSync(join(path, ".git"))) continue
    const origin = await Bun.$`git -C ${path} remote get-url origin`.quiet().nothrow()
    const remote = origin.text().trim().replace(/\.git$/, "").toLowerCase()
    const repo = (owner + "/" + name).toLowerCase()
    if (remote === "git@github.com:" + repo || remote === "https://github.com/" + repo) return path
  }
  // A repo need not have a local project. Only cache Git objects for these reviews.
  const path = join(home, "Library/Caches/reviewer", owner, name)
  if (!existsSync(join(path, ".git"))) await Bun.$`git init -q ${path}`
  return path
}

export async function checkout(pr: Pull) {
  const [, owner, name] = new URL(pr.html_url).pathname.split("/")
  if (!/^[\w-]+$/.test(owner) || !/^[\w.-]+$/.test(name) || name === "." || name === ".." ||
      !/^[a-f0-9]{40}$/.test(pr.head.sha)) throw new Error("Invalid PR repository or head")
  const cwd = await repository(owner, name)
  const refName = pr.head.sha
  const local = await Bun.$`git -C ${cwd} cat-file -e ${refName + "^{commit}"}`.quiet().nothrow()
  if (local.exitCode !== 0) {
    const token = (await Bun.$`gh auth token --hostname github.com --user ${owner}`.text()).trim()
    const url = `https://github.com/${owner}/${name}.git`
    // Fetch the base repo's PR ref, including for forks, without moving any local refs.
    await Bun.$`git -C ${cwd} -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch --no-tags --no-write-fetch-head ${url} ${"refs/pull/" + pr.number + "/head"}`
      .env({...process.env, GH_TOKEN: token, GIT_TERMINAL_PROMPT: "0"}).quiet()
  }
  const { worktree: {path} } = await rpc<{worktree:{path:string}}>("vcs.createWorktree", {
    cwd, refName, path: null,
  })
  const remove = () => rpc("vcs.removeWorktree", {cwd, path, force: true})
  try {
    const actual = (await Bun.$`git -C ${path} rev-parse HEAD`.text()).trim()
    if (actual !== refName) throw new Error(`Expected ${refName}, got ${actual}`)
    return {path, remove}
  } catch (error) {
    await remove()
    throw error
  }
}
