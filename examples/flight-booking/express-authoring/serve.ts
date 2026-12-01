import path from "node:path"
import { Effect, Schema } from "../../../packages/core/node_modules/effect/dist/index.js"
import { BusinessWidget } from "../../../packages/core/src/plugin/business-widget"
import preview from "./index.html"

const [directory, sample, port] = Bun.argv.slice(2)
if (!directory || !sample) throw new Error("Usage: bun serve.ts <uiWidgets/name> <samples.json> [port]")

const { asset } = await Effect.runPromise(BusinessWidget.load(path.resolve(directory)))
if ("field" in asset) throw new Error(`${directory}: ${asset.field}`)
if (asset.resource.format !== "a2ui") throw new Error(`${directory}: expected an A2UI Widget`)

const samples = Schema.decodeUnknownSync(Schema.Array(Schema.JsonObject))(await Bun.file(sample).json())
for (const [index, record] of samples.entries()) {
  const field = asset.invalidAttribute(record)
  if (field) throw new Error(`${sample}[${index}].${field.map(String).join(".")}: invalid Widget attribute`)
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(port ?? 4371),
  development: false,
  routes: { "/": preview, "/preview.json": () => Response.json({ widget: asset.resource, samples }) },
})

console.log(server.url.href)
