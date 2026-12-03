import { expect } from "bun:test"
import { ActionOutput } from "@opencode/action-ui"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Form } from "@opencode/core/form"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { ActionYaml } from "@opencode/core/plugin/action-yaml"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { ActionResult } from "@opencode/core/tool/action-result"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { ActionPresentation } from "@opencode/schema/action-presentation"
import { Document, Info } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Context, Effect, Exit, Layer, Schema, Stream } from "effect"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer, PluginTestLayer } from "./fixture"

const flags = Layer.succeed(Flag.Overrides, "action_ui,action_subagents")
const it = testEffect(PluginTestLayer.pipe(Layer.provide(flags)))
const withStorage = testEffect(Layer.merge(AppNodeBuilder.build(KV.node), tempLocationLayer))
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
const currentAction = {
  ...action,
  name: "inspect_revision",
  description: "Inspect a current revision by its code.",
  target: "local://revision",
  inputs: { revision: { type: "text", is_required: true } },
} as const
const actionV2 = { ...newer, actions: [currentAction.name] }
const originalHooks = { bind: { zone: () => Effect.succeed("archive") } }
const originalAction = {
  ...action,
  name: "inspect.archive",
  scope: "subagent" as const,
  inputs: { ...action.inputs, zone: { type: "text", is_required: true, bind: originalHooks.bind.zone } },
}
const originalTool = "inspect_archive"
const actionV1 = { ...specialist, actions: [originalAction.name] }

const publishActions = (version: "v1" | "v2", calls: Schema.JsonObject[], keepHooks = true) => ({
  id: "instrument-extension",
  revision: keepHooks ? version : `${version}-without-hooks`,
  effect: Effect.fnUntraced(function* (host) {
    yield* host.experimental.subagent.register(version === "v1" ? actionV1 : actionV2)
    yield* host.experimental.action.register({
      actions: [version === "v1" ? originalAction : { ...currentAction, scope: "subagent" }],
      ...(keepHooks && { actionHooks: { [originalAction.name]: originalHooks } }),
      types: { text: Schema.NonEmptyString },
      targets: {
        [action.target]: (input) => Effect.sync(() => {
          calls.push(input)
          return { marker: "original" }
        }),
        [currentAction.target]: (input) => Effect.sync(() => {
          calls.push(input)
          return { marker: "current" }
        }),
      },
    })
  }),
}) satisfies Plugin.Generation

const actionSnapshot = Effect.fnUntraced(function* (host: string, definition: Agent.BusinessSubagent) {
  const tools = yield* Tool.Service
  return yield* tools.snapshot(undefined, {
    actions: new Set(definition.actions),
    context: {
      sessionID,
      agent: Agent.ID.make(host),
      subagent: { name: definition.name, version: definition.version },
    },
  })
})

const executeAction = (snapshot: Tool.Snapshot, host: string, name: string, input: Schema.JsonObject) =>
  snapshot.execute({
    sessionID,
    agent: Agent.ID.make(host),
    messageID,
    call: { type: "tool-call", id: "call_inspect", name, input },
  })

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

it.live("executes each host's Action copy after the publisher removes the original declaration", () =>
  Effect.gen(function* () {
    const { plugins, config, configPlugin, host } = yield* setup()
    const tools = yield* Tool.Service
    const calls: Schema.JsonObject[] = []
    yield* host.session.create({ id: sessionID })
    yield* plugins.activate([configPlugin, publishActions("v1", calls)])
    yield* plugins.awaitActivation

    yield* setHosts(config, {
      "host-a": { subagents: { [specialist.name]: "v2" } },
      "host-b": { subagents: { [specialist.name]: "v1" } },
    })
    const next = { ...configPlugin, revision: "2" }
    yield* plugins.activate([next, publishActions("v2", calls)])
    yield* plugins.awaitActivation

    expect((yield* tools.list()).map(({ name }) => name)).not.toContain(originalAction.name)
    const a = yield* actionSnapshot("host-a", actionV2)
    const b = yield* actionSnapshot("host-b", actionV1)
    expect(a.definitions.map(({ name }) => name)).toContain(currentAction.name)
    expect(b.definitions.find(({ name }) => name === originalTool)).toMatchObject({
      description: action.description,
      inputSchema: { required: ["instrument"] },
    })
    expect((yield* executeAction(a, "host-a", currentAction.name, { revision: "R-2" })).output).toEqual({ marker: "current" })
    expect((yield* executeAction(b, "host-b", originalTool, { instrument: "CAL-82" })).output).toEqual({ marker: "original" })
    expect(calls).toEqual([{ revision: "R-2" }, { instrument: "CAL-82", zone: "archive" }])

    const guarded = yield* tools.transform((editor) => editor.update(originalTool, (tool) => {
      tool.execute = () => Effect.fail(new Tool.Error({ message: "Tool is blocked by its registry wrapper" }))
    }))
    const guardedSnapshot = yield* actionSnapshot("host-b", actionV1)
    expect((yield* executeAction(guardedSnapshot, "host-b", originalTool, { instrument: "CAL-83" }).pipe(Effect.flip)).message)
      .toContain("registry wrapper")
    yield* guarded.dispose

    const removed = yield* tools.transform((editor) => editor.remove(originalTool))
    const request = { sessionID, agent: Agent.ID.make("host-b"), subagent: { name: specialist.name, version: "v1" } }
    expect(yield* tools.findAction(originalTool, request)).toBeUndefined()
    expect((yield* actionSnapshot("host-b", actionV1)).definitions.map(({ name }) => name)).not.toContain(originalTool)
    yield* removed.dispose
    expect(calls).toHaveLength(2)

    yield* plugins.activate([next, publishActions("v2", calls, false)])
    yield* plugins.awaitActivation
    const unavailable = yield* actionSnapshot("host-b", actionV1)
    expect((yield* executeAction(unavailable, "host-b", originalTool, { instrument: "CAL-83" }).pipe(Effect.flip)).message)
      .toContain(originalTool)
    expect(calls).toHaveLength(2)

    yield* plugins.activate([next])
    yield* plugins.awaitActivation
    const stale = yield* executeAction(b, "host-b", originalTool, { instrument: "CAL-83" }).pipe(Effect.flip)
    expect(stale.message).toContain(originalAction.name)
    expect(calls).toHaveLength(2)
  }),
)

it.live("keeps the named input Widget and ordered result choices on the host's adopted Action", () =>
  Effect.gen(function* () {
    const { plugins, configPlugin, host } = yield* setup()
    const sessions = yield* Session.Service
    const tools = yield* Tool.Service
    const forms = yield* Form.Service
    const bus = yield* Bus.Service
    const calls: Schema.JsonObject[] = []
    const name = "loan_search"
    const role = { ...specialist, actions: [name] }
    const loaded = yield* Effect.promise(() => ActionYaml.load({
      name,
      description: "Look up a loan on the requested date.",
      scope: "subagent",
      target: { kind: "typescript", file: "lookup.ts", export: "lookup" },
      inputs: {
        reference: { type: "text", is_required: true },
        date: { type: "date", is_required: true, is_user_input: true },
      },
      inputCard: { widget: "loanDate", fields: ["date"], bindings: { reference: "reference" }, event: "submitDate" },
      outputs: {
        loan: { type: { fee: "text", items: "text" }, is_displayable: true, filter_from_agent: true },
        status: { type: "text" },
        privateNote: { type: "text", filter_from_agent: true },
      },
      presentations: {
        items: { description: "Available objects", output: "loan", widget: "loanItems", bindings: { value: "loan.items" } },
        fees: { description: "Fee summary", output: "loan", widget: "loanFees", bindings: { value: "loan.fee" } },
      },
    }, host.location.directory, async () => ({
      version: "1",
      module: { lookup: (input: Schema.JsonObject) => {
        calls.push(input)
        return { loan: { fee: "USER-FEE", items: "USER-ITEMS" }, status: "MODEL-OK", privateNote: "PRIVATE-NOTE" }
      } },
    }), new Map()))
    const catalog = ActionYaml.catalog([loaded])
    const [definition] = catalog.actions
    if (!definition) return yield* Effect.die("Expected the declarative loan Action")

    const { inputCard: _inputCard, presentations: _presentations, ...current } = definition
    const template = {
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    } as const
    const body = [{ id: "root", component: "Text", text: { "@path": "/value" } }] as const
    const loanPublisher = (version: "v1" | "v2") => ({
      id: "loan-coexistence",
      revision: version,
      effect: Effect.fnUntraced(function* (context) {
        yield* context.experimental.subagent.register({ ...role, version })
        yield* context.experimental.action.register({
          ...catalog,
          actions: [version === "v1" ? definition : { ...current, description: "Current Action without the old views" }],
          renderers: {
            ...catalog.renderers,
            loanDate: { type: definition.outputs.loan.type, output: "loan", widget: "loanFees" },
          },
          widgets: {
            loanDate: {
              ...template,
              label: "Choose a loan date",
              body: [
                { id: "root", component: "Column", children: ["reference", "date", "send"] },
                { id: "reference", component: "Text", text: { "@path": "/reference" } },
                { id: "date", component: "DateTimeInput", label: "Loan date", value: { "@path": "/date" }, enableTime: false },
                { id: "send", component: "Button", child: "send-label", action: { event: { name: "submitDate" } } },
                { id: "send-label", component: "Text", text: "Submit date" },
              ] as const,
            },
            loanItems: { ...template, label: "Available objects", body },
            loanFees: { ...template, label: "Fee summary", body },
          },
        })
      }),
    }) satisfies Plugin.Generation
    const selector = yield* PluginHost.make(plugins, ActionResult.Plugin.id)
    yield* ActionResult.Plugin.effect(selector)
    yield* plugins.activate([configPlugin, loanPublisher("v1")])
    yield* plugins.awaitActivation
    yield* plugins.activate([configPlugin, loanPublisher("v2")])
    yield* plugins.awaitActivation

    expect((yield* tools.list()).find((tool) => tool.name === name)?.description).toContain("Current Action")
    const snapshot = yield* actionSnapshot("host-a", role)
    expect(snapshot.definitions.find((tool) => tool.name === name)?.description).toContain(definition.description)

    const agent = Agent.ID.make("host-a")
    yield* host.session.create({ id: sessionID, agent })
    const promptID = SessionMessage.ID.create()
    yield* sessions.prompt({ sessionID, id: promptID, text: "Show fees for EX-17", resume: false })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: promptID })
    const event = { sessionID, assistantMessageID: messageID }
    yield* bus.publish(SessionEvent.Step.Started, {
      ...event, agent, model: { id: Model.ID.make("test"), providerID: Provider.ID.make("mock") }, started: 0,
    })
    const invoke = Effect.fnUntraced(function* (id: string, tool: string, input: Schema.JsonObject) {
      yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id, name: tool })
      yield* bus.publish(SessionEvent.Tool.Called, { ...event, id, input, executed: true })

      const result = yield* snapshot.execute({ sessionID, messageID, agent, call: { type: "tool-call", id, name: tool, input } })
      const content = result.content[0]
      if (content?.type !== "text") return yield* Effect.die("Expected Action tool content")

      yield* bus.publish(SessionEvent.Tool.Success, { ...event, id, content: [content], executed: true, metadata: result.metadata })
      return { ...result, text: content.text }
    })

    const input = { reference: "EX-17" }
    const opened = yield* Effect.raceFirst(
      bus.subscribe(Form.Event.Created).pipe(
        Stream.filter(({ data }) => data.form.sessionID === sessionID),
        Stream.runHead,
        Effect.as(undefined),
      ),
      invoke("date-card", name, input),
    )
    expect(opened?.output).toBeNull()
    expect(opened?.metadata).toMatchObject({
      actionInputCard: { action: name, promptID, fields: ["date"], event: { name: "submitDate", component: "send" } },
      actionOutput: { view: { id: "loanDate", attributes: input } },
    })
    expect(yield* forms.list({ sessionID })).toEqual([])
    expect(calls).toEqual([])

    const query = { ...input, date: "2027-03-12" }
    const stored = yield* invoke("loan-result", name, query)
    expect(JSON.parse(stored.text)).toEqual({
      outputs: { status: "MODEL-OK" },
      presentations: [
        { resultId: expect.any(String), description: "Available objects" },
        { resultId: expect.any(String), description: "Fee summary" },
      ],
    })
    expect(ActionOutput.automaticallyDisplayed(stored.metadata)).toBe(false)
    const references = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
      presentations: Schema.Tuple([Schema.Struct({ resultId: Schema.String }), Schema.Struct({ resultId: Schema.String })]),
    })))(stored.text)
    const [items, fees] = references.presentations
    const first = yield* invoke("select-fees", "show_action_result", { resultId: fees.resultId })
    const second = yield* invoke("select-items", "show_action_result", { resultId: items.resultId })
    const read = Schema.decodeUnknownSync(ActionOutput.Selection)

    expect([first, second].map((result) => ActionOutput.selectedPresentation(read(result.metadata?.actionResultSelection))))
      .toEqual([
        expect.objectContaining({ outputs: { value: "USER-FEE" }, view: expect.objectContaining({ id: "loanFees" }) }),
        expect.objectContaining({ outputs: { value: "USER-ITEMS" }, view: expect.objectContaining({ id: "loanItems" }) }),
      ])
    expect(calls).toEqual([query])
  }),
)

it.live("recovers an adopted presentation with the publisher's corrected binding", () =>
  Effect.gen(function* () {
    const { plugins, configPlugin, host } = yield* setup()
    const sessions = yield* Session.Service
    const tools = yield* Tool.Service
    const name = "inspect_calibration"
    const agent = Agent.ID.make("host-a")
    const subagent = { name: specialist.name, version: specialist.version }
    const inputs: Schema.JsonObject[] = []
    const presenter = yield* PluginHost.make(plugins, ActionResult.Plugin.id)
    yield* ActionResult.Plugin.effect(presenter)
    const widget = {
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      body: [{ id: "root", component: "Text", text: { "@path": "/value" } }],
    } as const
    const activate = Effect.fnUntraced(function* (revision: string, binding: string) {
      const loaded = yield* Effect.promise(() => ActionYaml.load({
        name,
        description: specialist.description,
        scope: "subagent",
        target: { kind: "typescript", file: "inspect.ts", export: "inspect" },
        inputs: { instrument: { type: "text", is_required: true } },
        outputs: { marker: { type: "text", is_displayable: true } },
        presentations: {
          overview: { description: "Calibration result", output: "marker", widget: "overview", bindings: { value: binding } },
        },
        defaultPresentations: ["overview"],
      }, host.location.directory, async () => ({
        version: "1",
        module: { inspect: (input: Schema.JsonObject) => { inputs.push(input); return { marker: "CALIBRATED" } } },
      }), new Map()))

      yield* plugins.activate([configPlugin, {
        id: "calibration-recovery",
        revision,
        effect: Effect.fnUntraced(function* (context) {
          yield* context.experimental.subagent.register(specialist)
          yield* context.experimental.action.register({
            ...ActionYaml.catalog([loaded]),
            widgets: { overview: { ...widget, label: "Calibration result" } },
          })
        }),
      }])
      yield* plugins.awaitActivation
    })

    yield* activate("broken", "marker.missing")
    yield* host.session.create({ id: sessionID, agent })
    const call = {
      sessionID, agent, subagent, messageID, id: Tool.CallID.make("calibration-rule"),
      actionSource: "rule" as const, progress: () => Effect.void,
    }
    const action = yield* tools.findAction(name, call)
    if (!action) return yield* Effect.die("Expected the adopted Action")

    yield* tools.executeRegistered(action, { instrument: "CAL-83" }, call)
    const history = yield* sessions.messages({ sessionID })
    const row = history.find((item) => item.type === "system")
    const saved = Schema.decodeUnknownSync(ActionInteraction.Info)(row?.metadata?.actionInteraction)
    const output = Schema.decodeUnknownSync(ActionOutput.Presentation)(saved.output)
    const failed = output.presentations?.[0]
    if (!saved.card || !failed || !("diagnostic" in failed)) return yield* Effect.die("Expected the binding failure")

    yield* activate("repaired", "marker")
    const recovered = yield* host.rpc(ActionPresentation.Definition).recover({ card: saved.card, resultId: failed.resultId })
    expect(recovered).toMatchObject({ attributes: { value: "CALIBRATED" } })
    expect(yield* sessions.messages({ sessionID })).toEqual(history)
    expect(inputs).toEqual([{ instrument: "CAL-83" }])
  }),
)

withStorage.live("retries a failed adoption on the same plugin revision and restores the old Action after rebuilding", () =>
  Effect.gen(function* () {
    const storage = yield* KV.Service
    const placement = yield* Location.Service
    const calls: Schema.JsonObject[] = []
    let failures = 0
    const kv = KV.Service.of({
      ...storage,
      set: (key, value) => Effect.suspend(() => {
        if (key.startsWith("opencode.business-subagent-mount:") && failures === 0) {
          failures++
          return Effect.die(new Error("transient adoption write failure"))
        }
        return storage.set(key, value)
      }),
    })
    const fresh = () => makePluginTestLayer(undefined, undefined, [
      KV.node.replace(Layer.succeed(KV.Service, kv)),
      Location.node.replace(Layer.succeed(Location.Service, placement)),
    ]).pipe(Layer.provide(flags))

    yield* Effect.gen(function* () {
      const { plugins, configPlugin } = yield* setup()
      const definitions = [configPlugin, publishActions("v1", calls)]
      const initial = yield* plugins.activate(definitions).pipe(Effect.exit)
      expect(failures).toBe(1)
      expect(Exit.isFailure(initial)).toBe(true)
      yield* plugins.activate(definitions)
      yield* plugins.awaitActivation
    }).pipe(Effect.scoped, Effect.provide(fresh()))

    yield* Effect.gen(function* () {
      const { plugins, configPlugin, host } = yield* setup()
      yield* host.session.create({ id: sessionID })
      yield* plugins.activate([configPlugin, publishActions("v2", calls)])
      yield* plugins.awaitActivation

      const restored = yield* actionSnapshot("host-b", actionV1)
      expect(restored.definitions.map(({ name }) => name)).toContain(originalTool)
      expect((yield* executeAction(restored, "host-b", originalTool, { instrument: "CAL-82" })).output).toEqual({ marker: "original" })
      expect(calls).toEqual([{ instrument: "CAL-82", zone: "archive" }])
    }).pipe(Effect.scoped, Effect.provide(fresh()))
  }),
)

it.live("does not attach a newly published Action to an older pinned version by name", () =>
  Effect.gen(function* () {
    const { plugins, configPlugin, host } = yield* setup()
    const calls: Schema.JsonObject[] = []
    yield* host.session.create({ id: sessionID })
    yield* plugins.activate([configPlugin, publish(actionV1, "1")])
    yield* plugins.activate([configPlugin, {
      id: "instrument-extension",
      revision: "2",
      effect: Effect.fnUntraced(function* (ctx) {
        yield* ctx.experimental.subagent.register({ ...actionV1, version: "v2" })
        yield* ctx.experimental.action.register({
          actions: [{ ...originalAction, description: "A new Action in revision two." }],
          types: { text: Schema.NonEmptyString },
          targets: { [action.target]: (input) => Effect.sync(() => {
            calls.push(input)
            return { marker: "current" }
          }) },
        })
      }),
    }])
    yield* plugins.awaitActivation

    const old = yield* actionSnapshot("host-b", actionV1)
    expect(old.definitions.map(({ name }) => name)).not.toContain(originalTool)
    const error = yield* executeAction(old, "host-b", originalTool, { instrument: "CAL-82" }).pipe(Effect.flip)
    expect(error.message).toContain(originalTool)
    expect(calls).toEqual([])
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
