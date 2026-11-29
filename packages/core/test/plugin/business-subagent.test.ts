import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { Flag } from "@opencode/core/flag"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Tool } from "@opencode/core/tool"
import { Document, Info } from "@opencode/schema/config"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui,action_subagents"))))
const specialist = {
  name: "calibration.inspector",
  version: "v1",
  description: "Inspect instrument calibration.",
  instructions: "Use the inspector Action to verify calibration.",
  actions: ["inspect_calibration"],
}
const newer = { ...specialist, version: "v2", instructions: "Use the revision two instructions." }
const sessionID = Session.ID.make("ses_inspection")
const messageID = SessionMessage.ID.make("msg_inspection")
const action = {
  name: "inspect_calibration",
  description: "Check calibration for the supplied instrument.",
  target: "local://inspect",
  inputs: { instrument: { type: "text", is_required: true } },
  outputs: { marker: { type: "text" } },
} as const

const setup = Effect.fnUntraced(function* () {
  const plugins = yield* Plugin.Service
  const config = yield* Config.Test
  const services = yield* Effect.context<Agent.Service | Config.Service | FSUtil.Service | Global.Service>()
  const configPlugin = {
    id: ConfigAgentPlugin.Plugin.id,
    revision: "1",
    effect: (host) => ConfigAgentPlugin.Plugin.effect(host).pipe(Effect.provide(services)),
  } satisfies Plugin.Generation
  yield* config.setEntries([
    new Document({
      type: "document",
      info: Schema.decodeUnknownSync(Info)({
        agents: {
          "host-a": { subagents: { [specialist.name]: "v1" } },
          "host-b": { subagents: { [specialist.name]: "v1" } },
          "host-none": {},
          "host-missing": { subagents: { "missing.inspector": "v1" } },
          "host-version": { subagents: { [specialist.name]: "v3" } },
        },
      }),
    }),
  ])
  const host = yield* PluginHost.make(plugins, "observer")
  yield* plugins.activate([configPlugin])
  yield* plugins.awaitActivation
  return { plugins, host, configPlugin }
})

it.live("resolves an installed specialist only for hosts that pin the exact name and version", () =>
  Effect.gen(function* () {
    const { plugins, host, configPlugin } = yield* setup()
    const subagents = host.experimental.subagent
    expect(yield* subagents.list({ agentID: "host-a" })).toEqual([])

    yield* plugins.activate([
      configPlugin,
      {
        id: "instrument-extension",
        revision: "1",
        effect: Effect.fnUntraced(function* (ctx) {
          yield* ctx.experimental.subagent.register(specialist)
          yield* ctx.experimental.subagent.register(newer)
        }),
      },
    ])
    yield* plugins.awaitActivation

    expect(yield* subagents.list({ agentID: "host-a" })).toEqual([specialist])
    expect(yield* subagents.list({ agentID: "host-b" })).toEqual([specialist])
    expect(yield* subagents.list({ agentID: "host-none" })).toEqual([])
    expect(yield* subagents.list({ agentID: "host-missing" })).toEqual([])
    expect(yield* subagents.list({ agentID: "host-version" })).toEqual([])
  }),
)

it.live("runs a mounted specialist's Action once and keeps other hosts and stale tool lists from invoking it", () =>
  Effect.gen(function* () {
    const { plugins, host, configPlugin } = yield* setup()
    const tools = yield* Tool.Service
    const inputs: Schema.JsonObject[] = []
    const shared = { ...action, name: "shared_inspection" }
    yield* host.session.create({ id: sessionID })
    const invoke = Effect.fnUntraced(function* (host: string) {
      const agent = Agent.ID.make(host)
      const snapshot = yield* tools.snapshot(undefined, { context: { sessionID, agent } })
      const result = yield* snapshot.execute({
        sessionID,
        agent,
        messageID,
        call: { type: "tool-call", id: "call_inspect", name: action.name, input: { instrument: "CAL-82" } },
      }).pipe(Effect.result)
      return { exposed: snapshot.definitions.some((item) => item.name === action.name), result }
    })

    const uninstalled = yield* invoke("host-a")
    expect(uninstalled.exposed).toBe(false)
    expect(uninstalled.result._tag).toBe("Failure")

    yield* plugins.activate([
      configPlugin,
      {
        id: "instrument-extension",
        revision: "1",
        effect: Effect.fnUntraced(function* (ctx) {
          yield* ctx.experimental.subagent.register(specialist)
          yield* ctx.experimental.action.register({
            actions: [{ ...action, scope: "subagent" }, shared],
            types: { text: Schema.NonEmptyString },
            targets: {
              [action.target]: (input) =>
                Effect.sync(() => {
                  inputs.push(input)
                  return { marker: "verified-CAL-82" }
                }),
            },
          })
        }),
      },
    ])
    yield* plugins.awaitActivation

    for (const agent of ["host-none", "host-missing", "host-version"]) {
      const read = yield* invoke(agent)
      expect(read.exposed).toBe(false)
      expect(read.result._tag).toBe("Failure")
    }
    expect(inputs).toEqual([])

    const mounted = yield* invoke("host-a")
    expect(mounted.exposed).toBe(true)
    expect(mounted.result).toMatchObject({ _tag: "Success", success: { output: { marker: "verified-CAL-82" } } })
    expect(inputs).toEqual([{ instrument: "CAL-82" }])

    const agent = Agent.ID.make("host-none")
    const old = yield* tools.snapshot(undefined, { context: { sessionID, agent } })
    expect(old.definitions.map((item) => item.name)).toContain(shared.name)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => editor.mountSubagents(agent, { [specialist.name]: specialist.version }))
    const stale = yield* old.execute({
      sessionID,
      agent,
      messageID,
      call: { type: "tool-call", id: "call_stale", name: shared.name, input: { instrument: "CAL-83" } },
    }).pipe(Effect.flip)
    expect(stale.message).toContain(shared.name)
    expect(inputs).toHaveLength(1)
  }),
)
