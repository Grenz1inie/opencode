import { expect } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Tool } from "@opencode/core/tool"
import { ActionExamples } from "@opencode/core/tool/plugin/action-examples"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const it = testEffect(makePluginTestLayer().pipe(Layer.provide(Layer.succeed(Flag.Overrides, "flight_action"))))

it.live("keeps the existing examples enabled without installing flight tools", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, ActionExamples.Plugin.id)
    yield* ActionExamples.Plugin.effect(host)
    const tools = yield* Tool.Service
    const names = (yield* tools.list()).map((tool) => tool.name)
    expect(names).toContain("get_customer_reviews")
    expect(names).toContain("submit_case")
    expect(names).not.toContain("find_flights")
    expect(names).not.toContain("read_flight_result")
  }),
)
