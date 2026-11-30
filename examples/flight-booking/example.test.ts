import { afterAll, beforeAll, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
// Use the host's Effect instance when decoding schemas created by its loader.
import { Effect, Schema } from "../../packages/core/node_modules/effect/dist/index.js"
import path from "node:path"
import { Widget } from "../../packages/action-ui/src"
import { ActionYaml } from "../../packages/core/src/plugin/action-yaml"
import { BusinessWidget } from "../../packages/core/src/plugin/business-widget"
import { Agent } from "../../packages/schema/src/agent"
import { Config } from "../../packages/schema/src/config"
import { ConfigAgent } from "../../packages/schema/src/config/agent"
import host from "./opencode.json"

const directory = path.join(import.meta.dir, host.plugins[0]!)
const yaml = async (name: string) => Bun.YAML.parse(await Bun.file(path.join(directory, name)).text())
const declarations = await Promise.all(["search.action.yaml", "book.action.yaml"].map(async (name) =>
  ActionYaml.load(await yaml(name), directory, async () => { throw new Error("Expected a configured MCP target") }, new Map()),
))
const catalog = ActionYaml.catalog(declarations)
const [search, book] = catalog.actions
if (!search || !book) throw new Error("Missing booking actions")
const client = new Client({ name: "booking-test", version: "1" })
const input = { origin: "上海", destination: "成都", date: "2027-03-12" }

beforeAll(async () => {
  const [, ...args] = host.mcp.servers.ticketdesk.command
  await client.connect(new StdioClientTransport({
    command: process.execPath, args, cwd: import.meta.dir, env: { FLIGHT_FAIL_ONCE_DATE: "2027-03-13" },
  }))
}, 30_000) // Cold-start a real Bun MCP process on Windows.
afterAll(() => client.close())

test("the host mounts both actions and requires confirmation for widget bookings", async () => {
  const config = Schema.decodeUnknownSync(Config.Info, { onExcessProperty: "error" })(host)
  const main = Schema.decodeUnknownSync(ConfigAgent.MainAgent)(await yaml("main.agent.yaml"))
  const role = Schema.decodeUnknownSync(Agent.BusinessSubagent)(await yaml("booking.subagent.yaml"))
  const agent = config.agents?.[host.default_agent]
  expect(agent?.main_agent).toBe(main.name)
  expect(main.subagent_routes?.[0]?.target).toBe(role.name)
  expect(agent?.subagents?.[role.name]).toBe(role.version)
  expect(role.actions).toEqual([search.name, book.name])
  expect(book).toMatchObject({ invocation: "widget", confirmation: { title: "确认预订航班" } })
  expect(search.inputs.date).toMatchObject({ is_required: true, is_user_input: true })
  expect(search.followups).toMatchObject({ "change-date": { kind: "edit", field: "date" }, retry: { kind: "retry" } })
  const tools = (await client.listTools()).tools
  for (const action of [search, book]) {
    const target = catalog.targets[action.target]
    if (!target || typeof target === "function") throw new Error("Expected a configured MCP target")
    expect(host.mcp.servers).toHaveProperty(target.server)
    expect(tools.find(({ name }) => name === target.tool)?.outputSchema).toBeDefined()
    for (const name of [action.name, target.server + "_" + target.tool]) {
      expect(config.permissions?.findLast((p) => p.action === "*" || p.action === name)?.effect).toBe("allow")
    }
  }
})

async function bindCard(action: NonNullable<typeof search>, outputs: Schema.JsonObject) {
  const renderer = catalog.renderers?.[action.renderer!]
  if (!renderer?.output) throw new Error("Missing card renderer")
  Schema.decodeUnknownSync(catalog.types[renderer.type]!)(outputs[renderer.output])
  const { asset } = await Effect.runPromise(BusinessWidget.load(path.join(directory, "uiWidgets", renderer.widget)))
  if ("field" in asset) throw new Error(asset.field)
  const attrs = Schema.decodeUnknownSync(Schema.JsonObject)(Object.fromEntries(Object.entries(renderer.bindings ?? {})
    .map(([key, field]) => [key, Widget.bind("{!$attrs." + field + "}", { $attrs: outputs })])))
  expect(asset.invalidAttribute(attrs)).toBeUndefined()
  return { widget: renderer.widget, resource: asset.resource, attrs }
}

test("each offer button binds its own saved quote and yields the displayed itinerary and price", async () => {
  const result = await client.callTool({ name: "search", arguments: input })
  const outputs = Schema.decodeUnknownSync(Schema.JsonObject)(result.structuredContent)
  const offers = await bindCard(search, outputs)
  if (offers.resource.format === "a2ui") throw new Error("Expected the existing HXL offer card")
  const tree = Widget.render(offers.widget, offers.resource.body, offers.attrs)
  const rows = tree.children.filter((node) => node.renderer === "row")
  expect(rows).toHaveLength(2)
  const references = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const button = row.children.find((node) => node.renderer === "button")
    const operation = search.followups?.[button?.followup ?? ""]
    if (operation?.kind !== "invoke") throw new Error("Offer row needs a registered booking operation")
    expect(operation.action).toBe(book.name)
    const offerId = Widget.bind("{!$attrs." + operation.inputs.offerId + "}", { $attrs: outputs })
    const args = { offerId: Schema.decodeUnknownSync(Schema.String)(offerId) }
    const booked = await client.callTool({ name: "book", arguments: args })
    const receipt = Schema.decodeUnknownSync(Schema.JsonObject)(booked.structuredContent)
    const expected = index === 0 ? { flight: "FB101", fare: 680, times: "08:10–10:25" }
      : { flight: "FB205", fare: 920, times: "15:30–17:55" }
    expect(receipt).toMatchObject({ receipt: { ...expected, date: input.date, route: "上海 → 成都" } })
    expect(button?.attributes.label).toContain(expected.flight)
    const reference = Schema.decodeUnknownSync(Schema.String)(Widget.bind("{!$attrs.receipt.reference}", { $attrs: receipt }))
    references.add(reference)
    const card = await bindCard(book, receipt)
    expect(card.widget).toBe("flightReceipt")
    expect(card.resource).toMatchObject({
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    })
    expect(card.attrs).toEqual({ ...expected, date: input.date, route: "上海 → 成都", reference })
    expect((await client.callTool({ name: "book", arguments: args })).structuredContent).toEqual(receipt)
  }
  expect(references.size).toBe(2)
})

test("the changed date survives a transient failure and retry, and unknown quotes cannot be booked", async () => {
  const request = { name: "search", arguments: { ...input, date: "2027-03-13" } }
  expect((await client.callTool(request)).isError).toBe(true)
  const next = await client.callTool(request)
  expect(next.structuredContent).toMatchObject({ offers: { route: "上海 → 成都", date: "2027-03-13" } })
  expect((await client.callTool({ name: "book", arguments: { offerId: "unknown" } })).isError).toBe(true)
  expect((await client.callTool({ name: "search", arguments: { ...input, date: "2027-02-30" } })).isError).toBe(true)
})
