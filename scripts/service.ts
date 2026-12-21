import { homedir } from "node:os"
import { join } from "node:path"
import { rm } from "node:fs/promises"
import { ensureProject } from "../src/t3"

const home = homedir()
const project = join(import.meta.dir, "..")
const label = "com.stefan.reviewer"
const file = join(home, "Library/LaunchAgents", label + ".plist")
const domain = "gui/" + process.getuid!()
const service = domain + "/" + label
const log = join(home, "Library/Logs/reviewer.log")

switch (Bun.argv[2]) {
  case "install": {
    await ensureProject()
    const job = {
      Label: label,
      WorkingDirectory: project,
      ProgramArguments: [join(home, ".bun/bin/bun"), "--no-env-file", "src/index.ts", "run"],
      EnvironmentVariables: {
        PATH: [join(home, ".local/bin"), join(home, ".bun/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      },
      StartInterval: 60,
      RunAtLoad: true,
      StandardOutPath: log,
      StandardErrorPath: log,
    }
    const input = new Blob([JSON.stringify(job)])
    await Bun.$`plutil -convert xml1 -o ${file} - < ${input}`
    const loaded = await Bun.$`launchctl print ${service}`.quiet().nothrow()
    if (loaded.exitCode === 0) await Bun.$`launchctl bootout ${service}`.quiet().nothrow()
    await Bun.$`launchctl bootstrap ${domain} ${file}`
    console.log("Reviewer installed. Log at", log)
    break
  }
  case "status":
    await Bun.$`launchctl print ${service}`
    break
  case "remove":
    await Bun.$`launchctl bootout ${service}`
    await rm(file, { force: true })
    break
  default:
    throw new Error("Usage: bun run service install | status | remove")
}
