import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { rm } from "node:fs/promises"
import { ensureProject } from "../src/t3"

const home = homedir()
const project = join(import.meta.dir, "..")
const domain = "gui/" + process.getuid!()
const launchAgents = join(home, "Library/LaunchAgents")
const tunnelConfig = join(home, ".cloudflared/reviewer.yml")

const appLabel = "com.stefan.reviewer"
const tunnelLabel = "com.stefan.reviewer.tunnel"
const appPlist = join(launchAgents, appLabel + ".plist")
const tunnelPlist = join(launchAgents, tunnelLabel + ".plist")
const appLog = join(home, "Library/Logs/reviewer.log")
const tunnelLog = join(home, "Library/Logs/reviewer-tunnel.log")

const pathEnv = [
  join(home, "bin"),
  join(home, ".local/bin"),
  join(home, ".bun/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
].join(":")

async function installAgent(label: string, plist: string, job: Record<string, unknown>) {
  const input = new Blob([JSON.stringify(job)])
  await Bun.$`plutil -convert xml1 -o ${plist} - < ${input}`
  const service = `${domain}/${label}`
  const loaded = await Bun.$`launchctl print ${service}`.quiet().nothrow()
  if (loaded.exitCode === 0) {
    await Bun.$`launchctl bootout ${service}`.quiet().nothrow()
    // launchctl bootout tears down asynchronously; wait until unloaded before bootstrapping.
    for (let i = 0; i < 25; i++) {
      const still = await Bun.$`launchctl print ${service}`.quiet().nothrow()
      if (still.exitCode !== 0) break
      await Bun.sleep(200)
    }
  }
  await Bun.$`launchctl bootstrap ${domain} ${plist}`
}

async function removeAgent(label: string, plist: string) {
  await Bun.$`launchctl bootout ${domain}/${label}`.quiet().nothrow()
  await rm(plist, { force: true })
}

switch (Bun.argv[2]) {
  case "install": {
    await ensureProject()
    const envManager = Bun.which("env-manager") ?? join(home, ".bun/bin/env-manager")
    const cloudflared = Bun.which("cloudflared") ?? "/opt/homebrew/bin/cloudflared"
    if (!existsSync(tunnelConfig)) {
      throw new Error(`Missing Cloudflare tunnel config at ${tunnelConfig}`)
    }
    await installAgent(appLabel, appPlist, {
      Label: appLabel,
      WorkingDirectory: project,
      ProgramArguments: [envManager, "run", "--", join(home, ".bun/bin/bun"), "--no-env-file", "src/index.ts", "serve"],
      EnvironmentVariables: { PATH: pathEnv, HOME: home },
      KeepAlive: true,
      RunAtLoad: true,
      StandardOutPath: appLog,
      StandardErrorPath: appLog,
    })
    await installAgent(tunnelLabel, tunnelPlist, {
      Label: tunnelLabel,
      WorkingDirectory: project,
      ProgramArguments: [cloudflared, "tunnel", "--config", tunnelConfig, "--no-autoupdate", "run"],
      EnvironmentVariables: { PATH: pathEnv, HOME: home },
      KeepAlive: true,
      RunAtLoad: true,
      StandardOutPath: tunnelLog,
      StandardErrorPath: tunnelLog,
    })
    console.log("Reviewer installed.")
    console.log("  Server log:", appLog)
    console.log("  Tunnel log:", tunnelLog)
    break
  }
  case "status": {
    for (const label of [appLabel, tunnelLabel]) {
      console.log(`=== ${label} ===`)
      const res = await Bun.$`launchctl print ${domain}/${label}`.nothrow()
      if (res.exitCode !== 0) console.log("not loaded")
    }
    break
  }
  case "remove": {
    await removeAgent(appLabel, appPlist)
    await removeAgent(tunnelLabel, tunnelPlist)
    console.log("Reviewer services removed.")
    break
  }
  default:
    throw new Error("Usage: bun run service install | status | remove")
}
