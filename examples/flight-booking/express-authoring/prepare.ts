import { cp, mkdir } from "node:fs/promises"
import path from "node:path"
import { Schema } from "../../../packages/core/node_modules/effect/dist/index.js"
import config from "../opencode.json"

const directory = Bun.argv[2]
if (!directory) throw new Error("Usage: bun prepare.ts <new-project-directory>")

const project = path.resolve(directory)
const extension = path.join(project, "extension")
const sample = path.join(import.meta.dir, "sample")
await mkdir(project)
await cp(path.join(import.meta.dir, "../extension"), extension, { recursive: true })

const host = structuredClone(config)
host.mcp.servers.ticketdesk.command = [process.execPath, "run", path.join(import.meta.dir, "../booking-mcp.ts")]
await Bun.write(path.join(project, "opencode.json"), JSON.stringify(host, null, 2) + "\n")

const decode = Schema.decodeUnknownSync(Schema.JsonObject)
const action = Bun.file(path.join(extension, "search.action.yaml"))
const declaration = { ...decode(Bun.YAML.parse(await action.text())) }
declaration.renderer = decode(Bun.YAML.parse(await Bun.file(path.join(sample, "renderer.yaml")).text()))
delete declaration.followups
await Bun.write(action, JSON.stringify(declaration, null, 2) + "\n")

const widget = path.join(extension, "uiWidgets", "flightOffer")
await Bun.write(path.join(widget, "schema.json"), Bun.file(path.join(sample, "schema.json")))
console.log(widget)
