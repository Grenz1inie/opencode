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
import { Context, Effect, Layer, Schema } from "effect"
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

const setHosts = (config: Config.TestInterface, agents: unknown) =>
  config.setEntries([new Document({ type: "document", info: Schema.decodeUnknownSync(Info)({ agents }) })])

const publish = (definition: Agent.BusinessSubagent, revision: string, id = "instrument-extension") =>
  ({
    id,
    revision,
    effect: (host) => host.experimental.subagent.register(definition).pipe(Effect.asVoid),
  }) satisfies Plugin.Generation

const setup = Effect.fnUntraced(function* () {
  const plugins = yield* Plugin.Service
  const config = yield* Config.Test
  const services = Context.pick(Agent.Service, Config.Service, FSUtil.Service, Global.Service)(
    yield* Effect.context<Agent.Service | Config.Service | FSUtil.Service | Global.Service>(),
  )
  const configPlugin = {
    id: ConfigAgentPlugin.Plugin.id,
    revision: "1",
    effect: (host) => ConfigAgentPlugin.Plugin.effect(host).pipe(Effect.provide(services)),
  } satisfies Plugin.Generation
  yield* setHosts(config, {
    "host-a": { subagents: { [specialist.name]: "v1" } },
    "host-b": { subagents: { [specialist.name]: "v1" } },
    "host-none": {},
    "host-missing": { subagents: { "missing.inspector": "v1" } },
    "host-version": { subagents: { [specialist.name]: "v3" } },
  })
  const host = yield* PluginHost.make(plugins, "observer")
  yield* plugins.activate([configPlugin])
  yield* plugins.awaitActivation
  return { plugins, host, config, configPlugin }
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

it.live("customizes one host's copy without changing the other host or the published definition", () =>
  Effect.gen(function* () {
    const { plugins, host, config, configPlugin } = yield* setup()
    const local = {
      description: "Inspect only rack instruments.",
      instructions: "Ask for the inspection purpose before using an Action.",
      actions: ["inspect_rack"],
    }
    yield* setHosts(config, {
      "host-a": { subagents: { [specialist.name]: { version: "v1", ...local } } },
      "host-b": { subagents: { [specialist.name]: "v1" } },
    })
    yield* plugins.activate([{ ...configPlugin, revision: "2" }, publish(specialist, "1")])
    yield* plugins.awaitActivation

    const subagents = host.experimental.subagent
    expect(yield* subagents.list({ agentID: "host-a" })).toEqual([{ ...specialist, ...local }])
    expect(yield* subagents.list({ agentID: "host-b" })).toEqual([specialist])
    expect(specialist.actions).toEqual(["inspect_calibration"])
  }),
)

it.live("adopts before the first request and revokes copies until their original publisher returns", () =>
  Effect.gen(function* () {
    const { plugins, host, config, configPlugin } = yield* setup()
    const activate = (revision: string, ...providers: Plugin.Generation[]) =>
      plugins.activate([{ ...configPlugin, revision }, ...providers]).pipe(Effect.andThen(plugins.awaitActivation))
    const subagents = host.experimental.subagent
    const v2 = { ...newer, actions: ["inspect_v2"] }
    const a = { agentID: "host-a" }
    const b = { agentID: "host-b" }
    yield* activate("1", {
      id: "failed-extension",
      revision: "1",
      effect: Effect.fnUntraced(function* (ctx) {
        yield* ctx.experimental.subagent.register(specialist)
        yield* ctx.experimental.subagent.list(a)
        return yield* Effect.die(new Error("setup failed after listing its registration"))
      }),
    })
    yield* activate("1", publish(specialist, "1"))
    yield* activate("1", publish(v2, "2"))

    expect(yield* subagents.list(a)).toEqual([specialist])
    expect(yield* subagents.list(b)).toEqual([specialist])

    yield* setHosts(config, {
      "host-a": { subagents: { [specialist.name]: "v2" } },
      "host-b": { subagents: { [specialist.name]: "v1" } },
    })
    yield* activate("2", publish(v2, "2"))
    expect(yield* subagents.list(a)).toEqual([v2])
    expect(yield* subagents.list(b)).toEqual([specialist])

    yield* setHosts(config, { "host-a": {}, "host-b": { subagents: { [specialist.name]: "v1" } } })
    yield* activate("3", publish(v2, "2"))
    expect(yield* subagents.list(a)).toEqual([])
    expect(yield* subagents.list(b)).toEqual([specialist])

    yield* activate("3")
    expect(yield* subagents.list(b)).toEqual([])
    yield* activate("3", publish(specialist, "1", "different-extension"))
    expect(yield* subagents.list(b)).toEqual([])
    yield* activate("3", publish(v2, "2"))
    expect(yield* subagents.list(b)).toEqual([specialist])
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

it.live("binds declared Action inputs before validation and ignores conflicting model arguments", () =>
  Effect.gen(function* () {
    const { plugins, host, configPlugin } = yield* setup()
    const tools = yield* Tool.Service
    const inputs: Schema.JsonObject[] = []
    yield* host.session.create({ id: sessionID })
    yield* plugins.activate([
      configPlugin,
      {
        id: "instrument-binding",
        revision: "1",
        effect: Effect.fnUntraced(function* (ctx) {
          yield* ctx.experimental.subagent.register(specialist)
          yield* ctx.experimental.action.register({
            actions: [{ ...action, scope: "subagent" }],
            types: { text: Schema.NonEmptyString },
            targets: {
              [action.target]: (input) => Effect.sync(() => {
                inputs.push(input)
                return { marker: "verified" }
              }),
            },
          })
        }),
      },
    ])
    yield* plugins.awaitActivation

    const agent = Agent.ID.make("host-a")
    const snapshot = (bindings: Schema.JsonObject) => tools.snapshot(undefined, {
      context: { sessionID, agent, subagent: { name: specialist.name, version: specialist.version, bindings } },
      actions: new Set(specialist.actions),
    })
    const invoke = (request: Tool.Snapshot, input: Schema.JsonObject) =>
      request.execute({
        sessionID,
        agent,
        messageID,
        call: { type: "tool-call", id: "call_bound", name: action.name, input },
      })
    const bound = yield* snapshot({ instrument: "CAL-FROM-HOST", extraneous: "skip" })
    const advertised = bound.definitions.find((tool) => tool.name === action.name)
    expect(advertised?.inputSchema.properties).toEqual({})
    expect(advertised?.inputSchema.required ?? []).toEqual([])

    yield* invoke(bound, {})
    yield* invoke(bound, { instrument: "CAL-FROM-MODEL" })
    const invalid = yield* snapshot({ instrument: 42 })
    expect((yield* invoke(invalid, { instrument: "CAL-FROM-MODEL" }).pipe(Effect.flip)).message).toContain("instrument")
    expect(inputs).toEqual([{ instrument: "CAL-FROM-HOST" }, { instrument: "CAL-FROM-HOST" }])
  }),
)
