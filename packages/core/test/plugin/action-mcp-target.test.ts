import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { Mcp } from "@opencode/core/mcp/index"
import { Plugin } from "@opencode/core/plugin"
import { Tool } from "@opencode/core/tool"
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
