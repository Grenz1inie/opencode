import { cp, mkdir } from "node:fs/promises"
import path from "node:path"
import config from "../opencode.json"

const directory = Bun.argv[2]
if (!directory) throw new Error("Usage: bun prepare.ts <new-project-directory>")

const project = path.resolve(directory)
const extension = path.join(project, "extension")
await mkdir(project)
await cp(path.join(import.meta.dir, "../extension"), extension, { recursive: true })

const host = structuredClone(config)
host.mcp.servers.ticketdesk.command = [process.execPath, "run", path.join(import.meta.dir, "../booking-mcp.ts")]
await Bun.write(path.join(project, "opencode.json"), JSON.stringify(host, null, 2) + "\n")
console.log(path.join(extension, "uiWidgets", "flightOffer"))
