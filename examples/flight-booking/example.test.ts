import { afterAll, beforeAll, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
// Use the host's Effect instance when decoding schemas created by its loader.
import { Effect, Schema } from "../../packages/core/node_modules/effect/dist/index.js"
import path from "node:path"
import { ActionOutput, Widget } from "../../packages/action-ui/src"
import { ActionYaml } from "../../packages/core/src/plugin/action-yaml"
import { BusinessWidget } from "../../packages/core/src/plugin/business-widget"
import { Agent } from "../../packages/schema/src/agent"
import { Config } from "../../packages/schema/src/config"
import { ConfigAgent } from "../../packages/schema/src/config/agent"
import { compileWidget } from "./express-authoring/compile"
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

test("the host pins the record booking role to v2 and mounts its declared actions", async () => {
  const config = Schema.decodeUnknownSync(Config.Info, { onExcessProperty: "error" })(host)
  const main = Schema.decodeUnknownSync(ConfigAgent.MainAgent)(await yaml("main.agent.yaml"))
  const role = Schema.decodeUnknownSync(Agent.BusinessSubagent, { onExcessProperty: "error" })(
    await yaml("booking.subagent.yaml"),
  )
  const agent = config.agents?.[host.default_agent]
  const route = main.subagent_routes?.[0]
  expect(agent?.main_agent).toBe(main.name)
  expect(route?.target).toBe(role.name)
  expect(agent?.subagents?.[role.name]).toBe("v2")
  expect(role.version).toBe("v2")

  const mounted = role.actions.map((name) => catalog.actions.find((action) => action.name === name))
  expect(mounted).toEqual([search, book])
  expect(catalog.renderers?.[search.renderer!]?.collection).toMatchObject({ path: "offers.records", key: "offerId" })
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

test("the selected non-first quote yields its own itinerary and price on the receipt", async () => {
  const trip = { ...input, date: "2027-03-14" }
  const result = await client.callTool({ name: "search", arguments: trip })
  const outputs = Schema.decodeUnknownSync(Schema.JsonObject)(result.structuredContent)
  const renderer = catalog.renderers?.[search.renderer!]
  if (!renderer?.output || !renderer.collection) throw new Error("Missing quotes collection")
  Schema.decodeUnknownSync(catalog.types[renderer.type]!)(outputs[renderer.output])

  const records = Schema.decodeUnknownSync(Schema.Array(Schema.JsonObject))(
    Widget.bind("{!$attrs." + renderer.collection.path + "}", { $attrs: outputs }),
  )
  const selected = records[2]
  const operation = search.followups?.book
  if (!selected || operation?.kind !== "invoke") throw new Error("Missing booking operation or saved quote")
  expect(operation).toMatchObject({
    action: book.name,
    record: { confirmation: { 航班: "flight", 时段: "times", 票价: "fare" } },
  })

  const offerId = Widget.bind("{!$attrs." + operation.inputs.offerId + "}", { $attrs: selected })
  const args = { offerId: Schema.decodeUnknownSync(Schema.String)(offerId) }
  const booked = await client.callTool({ name: "book", arguments: args })
  const receipt = Schema.decodeUnknownSync(Schema.JsonObject)(booked.structuredContent)
  const expected = { flight: "FB205", fare: 920, times: "15:30–17:55", date: trip.date, route: "上海 → 成都" }
  expect(receipt).toMatchObject({ receipt: expected })

  const reference = Schema.decodeUnknownSync(Schema.String)(Widget.bind("{!$attrs.receipt.reference}", { $attrs: receipt }))
  const card = await bindCard(book, receipt)
  expect(card.widget).toBe("flightReceipt")
  expect(card.resource).toMatchObject({
    format: "a2ui",
    version: "1.0",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
  })
  expect(card.attrs).toEqual({ ...expected, reference })
  expect((await client.callTool({ name: "book", arguments: args })).structuredContent).toEqual(receipt)
})

test("the changed date survives a transient failure and retry, and unknown quotes cannot be booked", async () => {
  const request = { name: "search", arguments: { ...input, date: "2027-03-13" } }
  expect((await client.callTool(request)).isError).toBe(true)
  const next = await client.callTool(request)
  expect(next.structuredContent).toMatchObject({ offers: { route: "上海 → 成都", date: "2027-03-13" } })
  expect((await client.callTool({ name: "book", arguments: { offerId: "unknown" } })).isError).toBe(true)
  expect((await client.callTool({ name: "search", arguments: { ...input, date: "2027-02-30" } })).isError).toBe(true)
})

test("search returns the same three flights in a different order for the reorder fixture", async () => {
  const ordinary = await client.callTool({ name: "search", arguments: input })
  const reordered = await client.callTool({ name: "search", arguments: { ...input, date: "2027-03-14" } })

  expect(ordinary.structuredContent).toMatchObject({
    offers: { records: [{ flight: "FB101" }, { flight: "FB205" }, { flight: "FB312" }] },
  })
  expect(reordered.structuredContent).toMatchObject({
    offers: { records: [{ flight: "FB312" }, { flight: "FB101" }, { flight: "FB205" }] },
  })
})

test("a model comparing flights receives fares and times without booking identifiers", async () => {
  const result = await client.callTool({ name: "search", arguments: { ...input, date: "2027-03-14" } })
  const output = Schema.decodeUnknownSync(Schema.JsonObject)(result.structuredContent)
  for (const [name, policy] of Object.entries(search.outputs)) {
    Schema.decodeUnknownSync(catalog.types[policy.type]!)(output[name])
  }

  const projections = ActionOutput.project(search.outputs, output)
  expect(Object.keys(projections.user)).toEqual(["offers"])

  const records = Schema.decodeUnknownSync(Schema.Array(Schema.JsonObject))(
    Widget.bind("{!$attrs.offers.records}", { $attrs: projections.user }),
  )
  expect(records).toHaveLength(3)
  for (const record of records) {
    expect(record).toMatchObject({ offerId: expect.any(String), fare: expect.any(Number) })
  }

  expect(projections.model).toEqual({ schedule: [
    { flight: "FB312", times: "18:50–21:05", fare: 760 },
    { flight: "FB101", times: "08:10–10:25", fare: 680 },
    { flight: "FB205", times: "15:30–17:55", fare: 920 },
  ] })
})

test("the installed search uses the authored Express Widget with a declared booking function", async () => {
  const renderer = catalog.renderers?.[search.renderer!]
  expect(renderer?.collection).toMatchObject({ path: "offers.records", key: "offerId" })
  if (!renderer) throw new Error("Missing quote renderer")

  const widget = path.join(directory, "uiWidgets", renderer.widget)
  const source = await Bun.file(path.join(import.meta.dir, "express-authoring/sample/flight-offer.express")).text()
  const schema = await Bun.file(path.join(widget, "schema.json")).text()
  const compiled = compileWidget(source, schema)
  expect(await Bun.file(path.join(widget, renderer.widget + ".json")).json()).toEqual(compiled)
  expect(compiled.body).toContainEqual(expect.objectContaining({
    component: "Button",
    variant: "primary",
    action: { functionCall: { "@call": "runAction", args: { operation: "book" } } },
  }))
})
