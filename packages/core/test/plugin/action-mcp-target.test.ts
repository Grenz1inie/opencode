import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { Mcp } from "@opencode/core/mcp/index"
import { Plugin } from "@opencode/core/plugin"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { Tool } from "@opencode/core/tool"
import { McpTool } from "@opencode/core/tool/mcp"
import { ToolOutput } from "@opencode/core/tool-output"
import { CustomerReviews } from "@opencode/flight-action"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Layer, Schema } from "effect"
import { emptyMcp } from "../fixture/mcp"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const server = "warehouses"
const tool = "read_inventory"
const target = "inventory"
const sessionID = Session.ID.make("ses_inventory")
const calls: Array<Parameters<Mcp.Interface["callTool"]>[0]> = []
const reviews = CustomerReviews.sample(false)
const mcp = Mcp.Service.of({
  ...emptyMcp,
  tools: () => Effect.succeed(["lookup_stock", "reserve_stock", "hours"].map((name) => ({
    name, server: Mcp.ServerName.make(server), inputSchema: { type: "object" as const },
  }))),
  callTool: (input) => Effect.sync(() => {
    calls.push(input)
    if (input.name === "reviews_invocable") {
      const isSuccess = input.args?.report !== "business-failed"
      return {
        isError: false,
        structured: [{ isSuccess: true, outputValues: { isSuccess, reviews, message: "WRAPPER_ONLY" } }],
        content: [{ type: "text", text: "RAW_MCP_COPY" }],
        outputSchema: { type: "object", required: [isSuccess ? "outputValues" : "missing"] },
      }
    }
    return {
      isError: false,
      structured: { item: { count: 5 }, staffNote: "USER_ONLY", undeclared: "UNDECLARED" },
      content: [{ type: "text", text: "RAW_MCP_COPY" }],
      outputSchema: { type: "object", required: ["item"] },
    }
  }),
})
const it = testEffect(makePluginTestLayer(undefined, undefined, [
  Mcp.node.replace(Layer.succeed(Mcp.Service, mcp)),
]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui,action_subagents"))))

it.live("keeps wrapped MCP targets out of routed model execution while the selected Action can call its target", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const mcpTools = yield* McpTool.Service
    const agents = yield* Agent.Service
    const subagent = { name: "stock.clerk", version: "v1" }
    const actions = ["stock_search", "stock_reserve"]
    yield* plugins.activate([{
      id: "routed-stock", revision: "1",
      effect: Effect.fnUntraced(function* (ctx) {
        yield* ctx.experimental.action.register({
          actions: actions.map((name) => ({
            name, description: name, target: name, scope: "subagent", inputs: {},
            outputs: { item: { type: "item", is_displayable: true } },
            ...(name === "stock_reserve" && { invocation: "widget", confirmation: { title: "Reserve?", message: "Reserve stock?" } }),
          })),
          types: { item: Schema.Struct({ count: Schema.Int }) },
          targets: {
            stock_search: { kind: "mcp", server, tool: "lookup_stock" },
            stock_reserve: { kind: "mcp", server, tool: "reserve_stock" },
            hours: { kind: "mcp", server, tool: "hours" },
          },
        })
        yield* ctx.experimental.subagent.register({ ...subagent, description: "Stock", instructions: "Inspect stock.", actions })
      }),
    }])
    yield* agents.transform((editor) => {
      editor.update(Agent.defaultID, (agent) => { agent.mode = "primary" })
      editor.mountSubagents(Agent.defaultID, { [subagent.name]: subagent.version })
    })
    yield* mcpTools.flush
    const context = { sessionID, agent: Agent.defaultID }
    const direct = PermissionPolicy.fromRules([{ action: "execute", resource: "*", effect: "deny" }])
    const names = ["lookup_stock", "reserve_stock"].map((tool) => McpTool.name(server, tool))
    const ordinary = yield* tools.snapshot(direct)
    expect(ordinary.definitions.map(({ name }) => name)).toEqual(expect.arrayContaining(names))
    const snapshots = [
      yield* tools.snapshot(direct, { actions: new Set<string>(), context }),
      yield* tools.snapshot(direct, { actions: new Set(actions), context: { ...context, subagent } }),
      yield* tools.snapshot(undefined, { actions: new Set(actions), context: { ...context, subagent } }),
    ] as const
    const invoke = (snapshot: Tool.Snapshot, name: string) => snapshot.execute({
      ...context, messageID: SessionMessage.ID.make("msg_stock"), call: { type: "tool-call", id: name, name, input: {} },
    })
    for (const snapshot of snapshots) {
      for (const name of names) {
        expect(snapshot.definitions.map((definition) => definition.name)).not.toContain(name)
        expect((yield* invoke(snapshot, name).pipe(Effect.flip)).message).toContain("No tool named")
      }
    }
    const [, active, codeMode] = snapshots
    expect(active.definitions.map(({ name }) => name)).toContain(McpTool.name(server, "hours"))
    expect(active.definitions.map(({ name }) => name)).not.toContain("stock_reserve")
    expect(JSON.stringify(codeMode.codeModeCatalog)).toContain("hours")
    expect(JSON.stringify(codeMode.codeModeCatalog)).not.toMatch(/lookup_stock|reserve_stock/)
    expect(calls.some((call) => call.name.endsWith("_stock"))).toBe(false)
    expect((yield* invoke(active, "stock_search")).output).toEqual({ item: { count: 5 } })
    expect(calls.filter((call) => call.name.endsWith("_stock"))).toEqual([
      { server, name: "lookup_stock", args: {}, sessionID, configuredOnly: true },
    ])
  }).pipe(Effect.provide(McpTool.layer.pipe(Layer.provide(Layer.mock(ToolOutput.Service, {}))))),
)

it.live("passes only the declared MCP target's structured output through the Action projections", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    yield* plugins.activate([{
      id: "inventory-test",
      revision: "1",
      effect: (context) => context.experimental.action.register({
        actions: [{
          name: "read_stock",
          description: "Read the count of stock for a known item.",
          target,
          widget: "stock/item",
          inputs: { code: { type: "text", is_required: true } },
          outputs: {
            item: { type: "item", is_displayable: true },
            staffNote: { type: "text", is_displayable: true, filter_from_agent: true },
          },
        }],
        targets: { [target]: { kind: "mcp", server, tool } },
        types: { text: Schema.String, item: Schema.Struct({ count: Schema.Int }) },
        widgets: {
          "stock/item": {
            label: "Inventory",
            body: { definition: "tile/text", attributes: { text: "{!$attrs.item.count}" } },
          },
        },
      }).pipe(Effect.asVoid),
    }])

    const snapshot = yield* tools.snapshot()
    expect(snapshot.definitions.map(({ name }) => name)).toContain("read_stock")
    const result = yield* snapshot.execute({
      sessionID, agent: Agent.ID.make("build"), messageID: SessionMessage.ID.make("msg_inventory"),
      call: { type: "tool-call", id: "call_inventory", name: "read_stock", input: { code: "A-17" } },
    })

    expect(calls.filter((call) => call.name === tool))
      .toEqual([{ server, name: tool, args: { code: "A-17" }, sessionID, configuredOnly: true }])
    expect(result.output).toEqual({ item: { count: 5 } })
    expect(result.content).toEqual([{ type: "text", text: '{"item":{"count":5}}' }])
    expect(result.metadata?.actionOutput).toMatchObject({
      view: { id: "stock/item" },
      outputs: { item: { count: 5 }, staffNote: "USER_ONLY" },
    })
    expect(JSON.stringify(result)).not.toMatch(/RAW_MCP_COPY|UNDECLARED/)
  }),
)

it.live("unwraps the registered Pronto response and checks business failure before the MCP schema", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    yield* plugins.activate([{
      id: "invocable-review-test",
      revision: "1",
      effect: (context) => context.experimental.action.register({
        actions: [{
          name: "review_report",
          description: "Read the report from the Pronto review action.",
          target: "pronto",
          inputs: { report: { type: "text", is_required: true } },
          outputs: { reviews: { type: "review-summary", is_displayable: true } },
        }],
        targets: {
          pronto: { kind: "mcp", server: "pronto", tool: "reviews_invocable", adapter: "pronto-review-invocable" },
        },
        types: {
          text: Schema.String,
          "review-summary": Schema.Struct({
            reviewCount: Schema.Int, averageRating: Schema.Number, items: Schema.Array(Schema.Json),
          }),
        },
      }).pipe(Effect.asVoid),
    }])

    const snapshot = yield* tools.snapshot()
    const execute = (report: string) => snapshot.execute({
      sessionID, agent: Agent.ID.make("build"), messageID: SessionMessage.ID.make("msg_reviews"),
      call: { type: "tool-call", id: `call_${report}`, name: "review_report", input: { report } },
    })
    const success = yield* execute("reviews")
    expect(success.output).toEqual({ reviews })
    expect(success.metadata?.actionOutput).toEqual({ outputs: { reviews } })
    expect(JSON.stringify(success)).not.toMatch(/RAW_MCP_COPY|WRAPPER_ONLY|outputValues/)
    const failure = yield* execute("business-failed").pipe(Effect.flip)
    expect(failure.metadata).toEqual({
      actionDiagnostic: { stage: "actionResult", path: "pronto/reviews_invocable · $.structuredContent[0].outputValues.isSuccess" },
      actionOutput: { outputs: {} },
    })
    expect(JSON.stringify(failure)).not.toContain(reviews.items[0]?.customerName)
    expect(calls.filter((call) => call.name === "reviews_invocable")).toEqual(
      ["reviews", "business-failed"].map((report) => ({
        server: "pronto", name: "reviews_invocable", args: { report }, sessionID, configuredOnly: true, prontoInvocable: true,
      })),
    )
  }),
)
