import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { Mcp } from "@opencode/core/mcp/index"
import { Plugin } from "@opencode/core/plugin"
import { Tool } from "@opencode/core/tool"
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
const calls: unknown[] = []
const mcp = Mcp.Service.of({
  ...emptyMcp,
  callTool: (input) => Effect.sync(() => {
    calls.push(input)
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
]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui"))))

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

    expect(calls).toEqual([{ server, name: tool, args: { code: "A-17" }, sessionID, configuredOnly: true }])
    expect(result.output).toEqual({ item: { count: 5 } })
    expect(result.content).toEqual([{ type: "text", text: '{"item":{"count":5}}' }])
    expect(result.metadata?.actionOutput).toMatchObject({
      view: { id: "stock/item" },
      outputs: { item: { count: 5 }, staffNote: "USER_ONLY" },
    })
    expect(JSON.stringify(result)).not.toMatch(/RAW_MCP_COPY|UNDECLARED/)
  }),
)
