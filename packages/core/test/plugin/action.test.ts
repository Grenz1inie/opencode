import { expect } from "bun:test"
import path from "node:path"
import { ActionOutput, Widget } from "@opencode/action-ui"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { Instructions } from "@opencode/core/instructions/index"
import { SessionHistory } from "@opencode/core/session/history"
import { ActionFormRuntime } from "@opencode/core/tool/action-form-history"
import { ActionFormSource } from "@opencode/core/tool/action-form-source"
import { ActionYaml } from "@opencode/core/plugin/action-yaml"
import { ActionFormHistory } from "@opencode/schema/action-form-history"
import { Bus } from "@opencode/core/bus"
import { Flag } from "@opencode/core/flag"
import { Form } from "@opencode/core/form"
import { KV } from "@opencode/core/kv"
import { Mcp } from "@opencode/core/mcp/index"
import { AbsolutePath } from "@opencode/core/schema"
import { Plugin } from "@opencode/core/plugin"
import { BusinessWidget } from "@opencode/core/plugin/business-widget"
import { PluginHost } from "@opencode/core/plugin/host"
import { ToolInputRepairPlugin } from "@opencode/core/plugin/tool-input-repair"
import { Permission } from "@opencode/core/permission"
import { Session as CoreSession } from "@opencode/core/session"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Tool } from "@opencode/core/tool"
import { ActionFollowupRuntime } from "@opencode/core/tool/action-followup"
import { ActionResult } from "@opencode/core/tool/action-result"
import type { Catalog, Definition } from "@opencode/plugin/action"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { bookingEditor, bookingType } from "../fixture/action-input"
import { emptyMcp } from "../fixture/mcp"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer, PluginTestLayer } from "./fixture"

const actionLayer = PluginTestLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui")))
const it = testEffect(actionLayer)
const scoped = testEffect(PluginTestLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui,action_subagents"))))

const view = {
  label: "Sample receipt",
  body: {
    definition: "tile/widget",
    children: [{ definition: "tile/text", attributes: { text: "{!$attrs.receipt.marker}" } }],
  },
}

const definition = {
  name: "inspect_sample",
  description: "Inspect the supplied sample ID.",
  target: "local://primary",
  widget: "sample/receipt",
  inputs: { sampleID: { type: "sampleId", is_required: true } },
  outputs: {
    receipt: { type: "receipt", is_displayable: true },
    note: { type: "sampleId", is_displayable: true, filter_from_agent: true },
  },
} satisfies Definition

const types = {
  sampleId: Schema.NonEmptyString,
  receipt: Schema.Struct({ sampleID: Schema.String, marker: Schema.String }),
}

function extension(id: string, catalog: Catalog): Plugin.Generation {
  return {
    id,
    revision: "1",
    effect: (context) => context.experimental.action.register(catalog).pipe(Effect.asVoid),
  }
}

const execute = (tools: Tool.Snapshot, input: unknown, name = definition.name) =>
  tools.execute({
    sessionID: Session.ID.make("ses_action"),
    agent: Agent.ID.make("build"),
    messageID: SessionMessage.ID.make("msg_action"),
    call: { type: "tool-call", id: "call_action", name, input },
  })

it.live("rejects invalid defaults and uses the same ready-input presentation order for YAML and plugin Actions", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const sessions = yield* CoreSession.Service
    const calls: Schema.JsonObject[] = []
    const lookup = (input: Schema.JsonObject) => {
      calls.push(input)
      return { receipt: { fee: "480 CNY", item: "Ceramics" } }
    }
    const target = { kind: "typescript", file: "lookup.ts", export: "lookup" }
    const yaml = {
      name: "yaml_lookup",
      description: "Look up a loan.",
      inputs: { reference: { type: "text", is_required: true } },
      outputs: { receipt: { type: { fee: "text", item: "text" }, is_displayable: true } },
      presentations: {
        fees: { description: "Show fees", output: "receipt", widget: "fees", bindings: { value: "receipt.fee" } },
        items: { description: "Show items", output: "receipt", widget: "items", bindings: { value: "receipt.item" } },
      },
    }
    const load = (name: string, defaultPresentations: readonly string[]) =>
      Effect.promise(() => ActionYaml.load({ ...yaml, name, target, defaultPresentations }, process.cwd(),
        async () => ({ module: { lookup }, version: "1" }), new Map()))

    const yamlCatalog = ActionYaml.catalog([
      yield* load("yaml_lookup", ["items", "fees"]),
      yield* load("invalid_yaml_lookup", ["missing"]),
    ])
    const [declaration] = yamlCatalog.actions
    if (!declaration) return yield* Effect.die("Expected the YAML Action")

    const pluginAction = { ...declaration, name: "plugin_lookup", target: "plugin_lookup" }
    const { defaultPresentations: _defaults, ...oldPluginAction } = pluginAction
    const widget = {
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      body: [{ id: "root", component: "Text", text: { "@path": "/value" } }],
    } as const

    yield* plugins.activate([extension("ordered-presentations", {
      ...yamlCatalog,
      actions: [
        ...yamlCatalog.actions,
        pluginAction,
        { ...pluginAction, name: "invalid_plugin_lookup", defaultPresentations: ["missing"] },
        { ...oldPluginAction, name: "legacy_rule_lookup", invocation: "rule" },
        { ...pluginAction, name: "fixed_rule_lookup", invocation: "rule" },
      ],
      targets: { ...yamlCatalog.targets, plugin_lookup: (input) => Effect.sync(() => lookup(input)) },
      widgets: { items: { ...widget, label: "Items" }, fees: { ...widget, label: "Fees" } },
    })])
    const snapshot = yield* tools.snapshot()
    const names = snapshot.definitions.map(({ name }) => name)

    expect(names).not.toContain("invalid_yaml_lookup")
    expect(names).not.toContain("invalid_plugin_lookup")
    expect((yield* tools.list()).some(({ name }) => name === "legacy_rule_lookup")).toBe(true)

    for (const name of ["yaml_lookup", "plugin_lookup"]) {
      const result = yield* execute(snapshot, { reference: "EX-17" }, name)
      const onlyFees = yield* execute(snapshot, { reference: "EX-17", presentationNames: ["fees"] }, name)

      expect(ActionOutput.automaticallyDisplayed(result.metadata)).toBe(true)
      expect(result.metadata?.actionOutput).toMatchObject({ presentations: [
        { name: "items", view: { attributes: { value: "Ceramics" } } },
        { name: "fees", view: { attributes: { value: "480 CNY" } } },
      ] })
      expect(onlyFees.metadata?.actionOutput).toMatchObject({ presentations: [
        { name: "fees", view: { attributes: { value: "480 CNY" } } },
      ] })
    }
    expect(calls).toEqual(Array.from({ length: 4 }, () => ({ reference: "EX-17" })))

    const host = yield* PluginHost.make(plugins, "ordered-rule-client")
    const { id: sessionID } = yield* host.session.create()
    const rule = {
      sessionID, agent: Agent.defaultID, messageID: SessionMessage.ID.create(), id: Tool.CallID.make("fixed-rule"),
      actionSource: "rule" as const, progress: () => Effect.void,
    }
    const active = yield* tools.findAction("fixed_rule_lookup", rule)
    if (!active) return yield* Effect.die("Expected the registered entry rule")

    yield* tools.executeRegistered(active, { reference: "EX-17", presentationNames: ["fees"] }, rule)
    const history = yield* sessions.messages({ sessionID })
    const saved = history.find(({ type }) => type === "system")
    expect(saved?.metadata?.actionInteraction).toMatchObject({
      status: "completed",
      output: { presentations: [{ name: "fees", view: { attributes: { value: "480 CNY" } } }] },
    })

    const legacy = yield* tools.findAction("legacy_rule_lookup", rule)
    if (!legacy) return yield* Effect.die("Expected the legacy entry rule")

    const original = yield* tools.executeRegistered(legacy, { reference: "EX-17" }, rule)
    expect(ActionOutput.automaticallyDisplayed(original.metadata)).toBe(false)
    expect(yield* sessions.messages({ sessionID })).toEqual(history)
    expect(calls).toEqual(Array.from({ length: 6 }, () => ({ reference: "EX-17" })))
  }),
)

it.live("exposes a follow-up affordance for a failed registered target and keeps its arguments private", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    yield* plugins.activate([
      extension("follow-up-marker", {
        actions: [{ ...definition, followups: { retry: { kind: "retry", label: "Run again" } } }],
        types,
        targets: { [definition.target]: () => Effect.fail(new Tool.Error({ message: "Target unavailable" })) },
        widgets: { [definition.widget]: view },
      }),
    ])

    const result = yield* execute(yield* tools.snapshot(), { sampleID: "internal-32" }).pipe(Effect.flip)

    expect(result.metadata).toEqual({
      actionFollowup: true,
      actionDiagnostic: { stage: "actionResult", path: "target" },
    })
    expect(JSON.stringify(result.metadata)).not.toContain("internal-32")
  }),
)

const openForm = <A, E>(invocation: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const created = yield* Deferred.make<Form.Info>()
    const unsubscribe = yield* bus.listen((event) => {
      if (event.type !== Form.Event.Created.type) return Effect.void
      const { form } = Schema.decodeUnknownSync(Form.Event.Created.data)(event.data)
      return Deferred.succeed(created, form).pipe(Effect.asVoid)
    })
    const fiber = yield* invocation.pipe(Effect.forkChild)
    const finished = Fiber.join(fiber).pipe(Effect.andThen(Effect.die("Action completed without opening a form")))
    const form = yield* Effect.raceFirst(Deferred.await(created), finished).pipe(Effect.ensuring(unsubscribe))
    return { form, fiber }
  })

it.live("retries a failed Action edit with the saved input", () =>
  Effect.gen(function* () {
    const original = { origin: "杭州", destination: "成都", date: "2027-03-12" }
    const changed = { ...original, date: "2027-03-13" }
    const calls: Schema.JsonObject[] = []
    const name = "search_schedule"
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, ActionFollowupRuntime.Plugin.id)
    yield* ActionFollowupRuntime.Plugin.effect(host)
    const bus = yield* Bus.Service
    const forms = yield* Form.Service
    const tools = yield* Tool.Service
    const { id: sessionID } = yield* host.session.create()
    yield* plugins.activate([extension("schedule-retry", {
      actions: [{
        name,
        target: "search",
        description: "Look up a route on the given date.",
        inputs: {
          origin: { type: "lightning__textType", is_required: true, is_user_input: true },
          destination: { type: "lightning__textType", is_required: true },
          date: { type: "lightning__dateType", is_required: true, is_user_input: true },
        },
        outputs: {
          quotedDate: { type: "date", is_displayable: true, filter_from_agent: true },
          fare: { type: "date" },
          hidden: { type: "date", filter_from_agent: true },
        },
        followups: { edit: { kind: "edit", field: "date", label: "Change date" }, retry: { kind: "retry", label: "Retry" } },
      }],
      types: { date: Schema.String },
      targets: { search: (input) => Effect.suspend(() => {
        calls.push(input)
        return calls.length === 2
          ? Effect.fail(new Tool.Error({ message: "Temporarily unavailable" }))
          : Effect.succeed({ quotedDate: input.date, fare: "priced-" + input.date, hidden: "unpublished" })
      }) },
    })])

    const agent = Agent.defaultID
    const messageID = SessionMessage.ID.create()
    const callID = "saved-schedule"
    const card = { sessionID, messageID, callID }
    const event = { sessionID, assistantMessageID: messageID }
    yield* bus.publish(SessionEvent.Step.Started, {
      ...event, agent, model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }, started: 0,
    })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id: callID, name })
    yield* bus.publish(SessionEvent.Tool.Called, { ...event, id: callID, input: original, executed: true })

    const snapshot = yield* tools.snapshot()
    const initial = yield* openForm(snapshot.execute({
      ...card, agent, call: { type: "tool-call", id: callID, name, input: { origin: original.origin, destination: original.destination } },
    }))
    yield* forms.reply({ id: initial.form.id, answer: { date: original.date } })
    const first = yield* Fiber.join(initial.fiber)
    yield* bus.publish(SessionEvent.Tool.Success, {
      ...event, id: callID, metadata: first.metadata, content: [{ type: "text", text: JSON.stringify(first.output) }], executed: true,
    })

    const client = host.rpc(ActionFollowup.Definition)
    const edit = yield* openForm(client.run({ card, revision: callID, operation: "edit" }))
    expect(edit.form.fields).toEqual([expect.objectContaining({ key: "date", format: "date", default: original.date })])
    expect(edit.form.metadata?.tool).toEqual({ messageID, id: callID })
    expect(calls).toEqual([original])
    yield* forms.reply({ id: edit.form.id, answer: { date: changed.date } })

    const failed = yield* Fiber.join(edit.fiber)
    if (!failed) return yield* Effect.die("Expected the failed Action revision")

    expect(failed).toMatchObject({ status: "failed", operations: [{ id: "retry", label: "Retry" }] })
    expect(failed.revision).not.toBe(callID)
    expect(failed.output).toBeUndefined()
    expect(yield* client.get(card)).toEqual(failed)
    expect(calls).toEqual([original, changed])

    const recovered = yield* client.run({ card, revision: failed.revision, operation: "retry" })
    if (!recovered) return yield* Effect.die("Expected the recovered Action revision")

    expect(recovered).toMatchObject({
      status: "completed",
      output: { outputs: { quotedDate: changed.date } },
      operations: [{ id: "edit", label: "Change date" }],
    })
    expect(yield* client.get(card)).toEqual(recovered)
    expect(calls).toEqual([original, changed, changed])
    const sessions = yield* CoreSession.Service
    const rows = (yield* sessions.messages({ sessionID, order: "asc" })).filter((message) => message.metadata?.actionInteraction)
    expect(rows.map((message) => [message.type, message.metadata?.actionInteraction])).toEqual([
      ["system", expect.objectContaining({ kind: "form", known: { origin: original.origin }, reusable: true })],
      ["user", expect.objectContaining({ kind: "submit", answer: { date: original.date }, form: initial.form })],
      ["system", expect.objectContaining({ kind: "result", status: "completed" })],
      ["system", expect.objectContaining({ kind: "form", form: edit.form })],
      ["user", expect.objectContaining({ kind: "submit", answer: { date: changed.date } })],
      ["system", expect.objectContaining({ kind: "result", status: "failed" })],
      ["user", expect.objectContaining({ kind: "retry" })],
      ["system", expect.objectContaining({ kind: "result", status: "completed", output: recovered.output })],
    ])
    expect(yield* sessions.inbox(sessionID)).toEqual([])
    const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
    expect(toLLMMessages(rows, model)).toEqual([])

    const replayHost = yield* PluginHost.make(plugins, ActionFormRuntime.Plugin.id)
    yield* ActionFormRuntime.Plugin.effect(replayHost)
    const replay = replayHost.rpc(ActionFormHistory.Definition)
    const db = (yield* Database.Service).db
    for (const fork of [false, true]) {
      const opened = yield* replay.open({ sessionID, formID: initial.form.id, fork })
      const date = fork ? "2027-03-15" : "2027-03-14"
      yield* replay.submit({ sessionID: opened.sessionID, formID: opened.formID, submissionID: "new-date", answer: { date } })
      yield* bus.publish(SessionEvent.InstructionsUpdated, { sessionID: opened.sessionID, delta: {} })
      const history = yield* SessionHistory.entriesForRunner(db, opened.sessionID, Instructions.empty, model)
      const wire = JSON.stringify(toLLMMessages(history.entries.map(({ message }) => message), model))
      expect(wire).toContain("priced-" + date)
      for (const field of ["quotedDate", "unpublished", initial.form.id]) expect(wire).not.toContain(field)
      if (fork) expect(wire).not.toContain("priced-2027-03-14")
      const visible = yield* sessions.messages({ sessionID: opened.sessionID, type: "system", order: "asc" })
      expect(JSON.stringify(visible)).toContain(date)
      expect(JSON.stringify(visible)).not.toContain("priced-")
      const saved = visible.map((msg) => msg.metadata?.actionInteraction).findLast((item) => item !== undefined)
      const result = Schema.decodeUnknownSync(ActionInteraction.Info)(saved)
      expect(result.status).toBe("completed")
      if (!result.card) return yield* Effect.die("Expected a replay result card")
      expect(yield* client.get(result.card)).toMatchObject({ revision: result.attemptID, operations: [{ id: "edit", label: "Change date" }] })
    }
  }),
  15_000,
)

const scopedSession = Session.ID.make("ses_action")

for (const scenario of ["bound route", "missing binding snapshot", "moved session", "revoked edit", "removed tool"] as const) {
  const received: Array<Parameters<Mcp.Interface["callTool"]>[0]> = []
  let permission = Effect.void
  const replayTest = testEffect(makePluginTestLayer(Layer.mock(Permission.Service, {
    assert: () => permission,
    assertNotDenied: () => Effect.void,
  }), undefined, [Mcp.node.replace(Layer.succeed(Mcp.Service, {
    ...emptyMcp,
    callTool: (input) => Effect.sync(() => {
      received.push(input)
      return { isError: false, structured: { receipt: "ok" }, content: [] }
    }),
  }))]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui"))))

  replayTest.live("saved query replay at dispatch: " + scenario, () => Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* CoreSession.Service
    const tools = yield* Tool.Service
    const forms = yield* Form.Service
    const bus = yield* Bus.Service
    const host = yield* PluginHost.make(plugins, ActionFormRuntime.Plugin.id)
    yield* ActionFormRuntime.Plugin.effect(host)
    const client = host.rpc(ActionFormHistory.Definition)
    const session = yield* host.session.create({ metadata: { route: "before-answer" } })
    const sessionID = session.id
    const name = "search_bound_route"
    let editable = true
    yield* plugins.activate([extension("bound-route", {
      actions: [{
        name, target: "lookup", description: "Search on the bound route.",
        inputs: {
          route: { type: "text", is_required: true, bind: ({ sessionMetadata }) => Effect.succeed(sessionMetadata?.route) },
          date: { type: "lightning__dateType", is_required: true, is_user_input: true },
        },
        outputs: { receipt: { type: "text", is_displayable: true } },
        followups: { edit: { kind: "edit", field: "date", label: "Change date", available: () => Effect.succeed(editable) } },
      }],
      types: { text: Schema.String },
      targets: { lookup: { kind: "mcp", server: "routes", tool: "lookup" } },
    })])
    const agent = Agent.defaultID
    const messageID = SessionMessage.ID.create()
    const event = { sessionID, assistantMessageID: messageID }
    const id = "query"
    yield* bus.publish(SessionEvent.Step.Started, {
      ...event, agent, model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }, started: 0,
    })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id, name })
    yield* bus.publish(SessionEvent.Tool.Called, { ...event, id, input: {}, executed: true })
    const snapshot = yield* tools.snapshot()
    const initial = yield* openForm(snapshot.execute({
      sessionID, messageID, agent, call: { type: "tool-call", id, name, input: {} },
    }))
    yield* sessions.setMetadata({ sessionID, metadata: { route: "private-original-route" } })
    yield* forms.reply({ id: initial.form.id, answer: { date: "2027-03-12" } })
    yield* Fiber.join(initial.fiber)
    expect(received.map((call) => call.args)).toEqual([{ route: "private-original-route", date: "2027-03-12" }])
    yield* sessions.setMetadata({ sessionID, metadata: { route: "private-new-route" } })
    const source = { sessionID, formID: initial.form.id }
    if (scenario === "missing binding snapshot") {
      const storage = yield* KV.Service
      const saved = yield* ActionFormSource.read(storage, sessionID, initial.form.id)
      if (!saved) return yield* Effect.die("Missing the original form")
      const { bound, ...legacy } = saved
      expect(bound).toEqual({ route: "private-original-route" })
      yield* ActionFormSource.capture(storage, legacy)
      const failure = yield* client.submit({ ...source, submissionID: "legacy", answer: { date: "2027-03-13" } }).pipe(Effect.flip)
      expect(failure).toMatchObject({ type: expect.stringMatching(/^(Rejected|Unavailable)$/) })
      expect(received).toHaveLength(1)
      return
    }
    if (scenario === "bound route") {
      for (const fork of [false, true]) {
        const opened = yield* client.open({ ...source, fork })
        expect(JSON.stringify(opened)).not.toContain("private-")
        const date = fork ? "2027-03-14" : "2027-03-13"
        yield* client.submit({ sessionID: opened.sessionID, formID: opened.formID, submissionID: date, answer: { date } })
        expect(received.at(-1)).toMatchObject({ sessionID: opened.sessionID, args: { date, route: "private-original-route" } })
        expect(JSON.stringify(yield* sessions.messages({ sessionID: opened.sessionID }))).not.toContain("private-")
      }
      expect(received).toHaveLength(3)
      return
    }
    const waiting = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    permission = Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release)))
    const pending = yield* client.submit({ ...source, submissionID: "replay", answer: { date: "2027-03-13" } })
      .pipe(Effect.result, Effect.forkChild)
    yield* Effect.raceFirst(Deferred.await(waiting), Fiber.join(pending).pipe(Effect.andThen(Effect.die("Missing permission request"))))
    if (scenario === "moved session") {
      const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
      yield* bus.publish(SessionEvent.Moved, { sessionID, location: { directory }, projectID: session.projectID })
      expect((yield* sessions.get(sessionID)).location.directory).toBe(directory)
    }
    if (scenario === "revoked edit") editable = false
    if (scenario === "removed tool") yield* tools.transform((editor) => editor.remove(name))
    yield* Deferred.succeed(release, undefined)
    const result = yield* Fiber.join(pending)
    expect(received).toHaveLength(1)
    expect(result).toMatchObject({ _tag: "Failure", failure: { type: expect.stringMatching(/^(Unavailable|Rejected)$/) } })
  }).pipe(Effect.ensuring(Effect.sync(() => {
    received.length = 0
    permission = Effect.void
  }))))
}

scoped.live("preserves the user fallback when selecting a saved Action with an invalid Widget", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, ActionResult.Plugin.id)
    yield* ActionResult.Plugin.effect(host)
    const bus = yield* Bus.Service
    const tools = yield* Tool.Service
    const { id: sessionID } = yield* host.session.create()
    const subagent = { name: "sample.replay", version: "v1" }
    const sessions = yield* CoreSession.Service
    const agent = Agent.defaultID
    const user = { receipt: { sampleID: "USER-RECEIPT", marker: "visible" } }
    const model = { modelOnly: "MODEL-ONLY" }
    let calls = 0
    const action = {
      ...definition,
      scope: "subagent",
      outputs: {
        receipt: { type: "receipt", is_displayable: true, filter_from_agent: true },
        modelOnly: { type: "sampleId" },
        hidden: { type: "sampleId", filter_from_agent: true },
      },
    } satisfies Definition
    const owner = yield* PluginHost.make(plugins, "sample-replay")
    const tmp = yield* tmpdirScoped()
    const template = {
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      body: [{ id: "root", component: "Text", text: { "@path": "/reference" } }],
    }
    const cases = [
      { name: "missing", composition: undefined, stage: "widget", suffix: "" },
      { name: "version", composition: { ...template, version: "99.0" }, stage: "widget", suffix: ".version.json.version" },
      { name: "catalog", composition: { ...template, catalogId: "https://invalid.example/catalog" }, stage: "widget", suffix: ".catalog.json.catalogId" },
      { name: "component", composition: { ...template, body: [{ id: "root", component: "RAW-COMPONENT" }] }, stage: "widget", suffix: ".component.json.body.0.component" },
      { name: "binding", composition: template, stage: "renderer", suffix: ".bindings.reference" },
    ] as const
    const widgets = yield* Effect.forEach(cases.filter(({ composition }) => composition !== undefined), ({ name, composition }) => {
      const directory = path.join(tmp.path, name)
      return Effect.promise(async () => {
        await Bun.write(path.join(directory, "schema.json"), JSON.stringify({
          type: "object",
          properties: {
            attributes: {
              "lightning:type": "lightning__objectType",
              required: ["reference"],
              properties: { reference: { "lightning:type": "lightning__textType" } },
            },
          },
        }))
        await Bun.write(path.join(directory, name + ".json"), JSON.stringify(composition))
      }).pipe(Effect.andThen(BusinessWidget.load(directory)))
    })
    const { widget: _widget, ...base } = action
    const actions = cases.map(({ name }) => ({ ...base, name: "replay_" + name, renderer: name }))
    yield* owner.registerActions({
      actions,
      types,
      renderers: Object.fromEntries(cases.map(({ name }) => [name, {
        widget: name,
        type: "receipt",
        output: "receipt",
        bindings: { reference: name === "binding" ? "hidden" : "receipt.sampleID" },
      }])),
      targets: { [action.target]: () => Effect.sync(() => {
        calls++
        return { ...user, ...model, hidden: "HIDDEN-OUTPUT" }
      }) },
    }, { package: "sample-widgets", assets: new Map(widgets.map(({ name, asset }) => [name, asset])) })
    const names = actions.map(({ name }) => name)
    yield* owner.experimental.subagent.register({
      ...subagent, description: "Replay samples", instructions: "Show the sample.", actions: names,
    })
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(agent, (entry) => { entry.mode = "primary" })
      editor.mountSubagents(agent, { [subagent.name]: subagent.version })
    })
    const snapshot = yield* tools.snapshot(undefined, {
      actions: new Set(names),
      context: { sessionID, agent, subagent },
    })
    const messageID = SessionMessage.ID.create()
    const event = { sessionID, assistantMessageID: messageID }
    const input = { sampleID: "request" }
    const modelRef = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
    yield* bus.publish(SessionEvent.Step.Started, {
      ...event, agent, model: modelRef, started: 0,
    })
    const run = (id: string, name: string, input: unknown) =>
      snapshot.execute({ sessionID, messageID, agent, call: { type: "tool-call", id, name, input } })
    for (const { name, stage, suffix } of cases) {
      const id = "saved-" + name
      const actionName = "replay_" + name
      yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id, name: actionName })
      yield* bus.publish(SessionEvent.Tool.Called, { ...event, id, input, executed: true })
      const result = yield* run(id, actionName, input)
      const resultId = ActionResult.referenceID({ sessionID, messageID, id })
      const diagnostic = { stage, path: `widgets.${name}${suffix}`, package: "sample-widgets" }
      const actionOutput = { outputs: user }
      const content = [{ type: "text", text: JSON.stringify({ resultId, outputs: model }) }] as const
      expect(result.output).toEqual(model)
      expect(result.metadata).toMatchObject({ actionOutput, actionDiagnostic: diagnostic })
      expect(result.content).toEqual(content)
      yield* bus.publish(SessionEvent.Tool.Success, { ...event, id, metadata: result.metadata, content, executed: true })
      const selector = { ...event, id: "select-" + name }
      yield* bus.publish(SessionEvent.Tool.Input.Started, { ...selector, name: "show_action_result" })
      yield* bus.publish(SessionEvent.Tool.Called, { ...selector, input: { resultId }, executed: true })
      const selected = yield* run(selector.id, "show_action_result", { resultId }).pipe(Effect.flip)
      expect(selected.message).toBe(`Cannot display the saved Action result at sample-widgets / ${diagnostic.path}.`)
      expect(selected.metadata).toEqual({ actionDiagnostic: diagnostic, actionOutput })
      yield* bus.publish(SessionEvent.Tool.Failed, {
        ...selector, error: toSessionError(selected), metadata: Schema.decodeUnknownSync(Schema.JsonObject)(selected.metadata), executed: true,
      })
    }
    expect(calls).toBe(cases.length)
    const message = yield* sessions.message({ sessionID, messageID })
    if (!message) return yield* Effect.die("Expected the saved Action and selector calls")
    const selectorResults = toLLMMessages([message], modelRef).flatMap(({ content }) =>
      content.filter((part) => part.type === "tool-result" && part.name === "show_action_result"),
    )
    expect(selectorResults).toHaveLength(cases.length)
    for (const marker of ["USER-RECEIPT", "MODEL-ONLY", "HIDDEN-OUTPUT", "RAW-COMPONENT", "invalid.example"]) {
      expect(JSON.stringify(selectorResults)).not.toContain(marker)
    }
  }),
)

scoped.live("selects two registered cards from one stored result without running the Action again", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, ActionResult.Plugin.id)
    yield* ActionResult.Plugin.effect(host)
    const bus = yield* Bus.Service
    const tools = yield* Tool.Service
    const agents = yield* Agent.Service
    const { id: sessionID } = yield* host.session.create()
    const { id: foreignSession } = yield* host.session.create()
    const agent = Agent.defaultID
    const subagent = { name: "museum.loan", version: "v1" }
    const action = {
      name: "lookup_loan",
      description: "Look up an exhibition loan.",
      target: "lookup",
      scope: "subagent" as const,
      inputs: {},
      outputs: {
        loan: { type: "loan", is_displayable: true, filter_from_agent: true },
        status: { type: "text" },
        privateNote: { type: "text", filter_from_agent: true },
      },
      presentations: {
        items: { description: "Show available objects", renderer: "loan/items" },
        fees: { description: "Show the fee summary", renderer: "loan/fees" },
        private: { description: "Show the private note", renderer: "loan/private" },
      },
    }
    const template = {
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      body: [{ id: "root", component: "Text", text: { "@path": "/value" } }],
    } as const
    const loan = { item: "EX-17-CELADON", fee: "480 CNY" }
    let calls = 0
    yield* plugins.activate([{
      id: ToolInputRepairPlugin.Plugin.id,
      revision: "1",
      effect: ToolInputRepairPlugin.Plugin.effect,
    }, {
      id: "loan-presentations",
      revision: "1",
      effect: (context) => Effect.gen(function* () {
        yield* context.experimental.subagent.register({
          ...subagent, description: "Loan specialist", instructions: "Use the saved loan.", actions: [action.name],
        })
        yield* context.experimental.action.register({
          actions: [action],
          types: { text: Schema.String, loan: Schema.Struct({ item: Schema.String, fee: Schema.String }) },
          widgets: {
            "loan-items": { ...template, label: "Available objects" },
            "loan-fees": { ...template, label: "Fees" },
          },
          renderers: {
            "loan/items": { type: "loan", output: "loan", widget: "loan-items", bindings: { value: "loan.item" } },
            "loan/fees": { type: "loan", output: "loan", widget: "loan-fees", bindings: { value: "loan.fee" } },
            "loan/private": { type: "text", output: "privateNote", widget: "loan-items" },
          },
          targets: { lookup: () => Effect.sync(() => {
            calls++
            return { loan, status: "MODEL-STATUS", privateNote: "PRIVATE-NOTE" }
          }) },
        })
      }),
    }])
    yield* agents.transform((editor) => {
      editor.update(agent, (entry) => { entry.mode = "primary" })
      editor.mountSubagents(agent, { [subagent.name]: subagent.version })
    })
    const snapshot = yield* tools.snapshot(undefined, {
      actions: new Set([action.name]),
      context: { sessionID, agent, subagent },
    })
    const messageID = SessionMessage.ID.create()
    const event = { sessionID, assistantMessageID: messageID }
    const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
    yield* bus.publish(SessionEvent.Step.Started, { ...event, agent, model, started: 0 })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id: "loan", name: action.name })
    yield* bus.publish(SessionEvent.Tool.Called, { ...event, id: "loan", input: {}, executed: true })
    const invoke = (id: string, name: string, input: unknown, owner = sessionID) =>
      snapshot.execute({ sessionID: owner, messageID, agent, call: { type: "tool-call", id, name, input } })
    const stored = yield* invoke("loan", action.name, {})
    const content = stored.content[0]
    if (content?.type !== "text") return yield* Effect.die("Expected model-visible Action content")
    const modelOutput = JSON.parse(content.text)
    expect(modelOutput).toEqual({
      outputs: { status: "MODEL-STATUS" },
      presentations: [
        { resultId: expect.any(String), description: "Show available objects" },
        { resultId: expect.any(String), description: "Show the fee summary" },
      ],
    })
    const [items, fees] = Schema.decodeUnknownSync(Schema.Tuple([
      Schema.Struct({ resultId: Schema.String }),
      Schema.Struct({ resultId: Schema.String }),
    ]))(modelOutput.presentations)
    expect(fees.resultId).not.toBe(items.resultId)
    expect(ActionOutput.automaticallyDisplayed(stored.metadata)).toBe(false)
    expect(stored.metadata?.actionOutput).toEqual({ outputs: { loan } })
    yield* bus.publish(SessionEvent.Tool.Success, {
      ...event, id: "loan", metadata: stored.metadata, content: [content], executed: true,
    })

    const selected = []
    for (const resultId of [fees.resultId, items.resultId]) {
      const card = yield* invoke(resultId, "show_action_result", { resultId })
      selected.push(ActionOutput.selectedPresentation(
        Schema.decodeUnknownSync(ActionOutput.Selection)(card.metadata?.actionResultSelection),
      )?.view)
      expect(JSON.stringify(card.content)).not.toMatch(/EX-17-CELADON|480 CNY|PRIVATE-NOTE/)
    }
    expect(selected).toEqual([
      expect.objectContaining({ id: "loan-fees", attributes: { value: "480 CNY" } }),
      expect.objectContaining({ id: "loan-items", attributes: { value: "EX-17-CELADON" } }),
    ])
    const textInput = yield* invoke("text-input", "show_action_result", JSON.stringify({ resultId: fees.resultId }))
    expect(textInput.metadata?.actionResultSelection).toMatchObject({ result: { view: { id: "loan-fees" } } })
    expect(textInput.metadata?.actionResultSelections).toBeUndefined()
    const fee = fees.resultId
    const item = items.resultId

    for (const [resultIds, expected] of [
      [[fee, item], [fee, item]], [[item, fee], [item, fee]], [[fee], [fee]], [[item, fee, item], [item, fee]],
    ] as const) {
      const batch = yield* invoke("batch", "show_action_result", { resultIds })
      const selections = Schema.decodeUnknownSync(Schema.Array(ActionOutput.Selection))(batch.metadata?.actionResultSelections)

      expect(selections.map((selection) => selection.id)).toEqual([...expected])
      expect(selections.map((selection) => ActionOutput.selectedPresentation(selection)?.view?.id))
        .toEqual(expected.map((id) => id === fee ? "loan-fees" : "loan-items"))
      expect(batch.metadata?.actionResultSelection).toBeUndefined()
      expect(JSON.stringify(batch.content)).not.toMatch(/result_|EX-17-CELADON|480 CNY|PRIVATE-NOTE/)
    }

    const base = ActionResult.referenceID({ sessionID, messageID, id: "loan" })
    for (const resultId of [base, base + "_00000000", ActionResult.presentationID(base, "private")]) {
      const error = yield* invoke("invalid", "show_action_result", { resultId }).pipe(Effect.flip)
      expect(error.message).toBe("This Action result is unavailable for display in this session.")
      expect(error.metadata).toBeUndefined()
      const batch = yield* invoke("invalid-batch", "show_action_result", { resultIds: [fee, resultId] }).pipe(Effect.flip)
      expect(batch.message).toBe(error.message)
      expect(batch.metadata).toBeUndefined()
    }
    const foreign = yield* invoke("foreign", "show_action_result", { resultId: fees.resultId }, foreignSession).pipe(Effect.flip)
    expect(foreign.message).toBe("This Action result is unavailable for display in this session.")
    const foreignBatch = yield* invoke("foreign-batch", "show_action_result", { resultIds: [fee, item] }, foreignSession).pipe(Effect.flip)
    expect(foreignBatch.message).toBe(foreign.message)
    expect(foreignBatch.metadata).toBeUndefined()

    for (const input of [{}, { resultIds: [] }, { resultId: fee, resultIds: [item] }]) {
      const invalid = yield* invoke("invalid-input", "show_action_result", input).pipe(Effect.flip)
      expect(invalid.metadata).toBeUndefined()
    }

    const override = { resultId: fees.resultId, widget: "loan-items" }
    for (const input of [override, JSON.stringify(override)]) {
      const error = yield* invoke("override", "show_action_result", input).pipe(Effect.flip)
      expect(error.message).toContain("widget")
      expect(error.metadata).toBeUndefined()
    }
    expect(calls).toBe(1)
  }),
)

const reorderedChoices = [
  { code: "offer-gamma", flight: "GAMMA-308", fare: 413 },
  { code: "offer-alpha", flight: "ALPHA-101", fare: 981 },
  { code: "offer-beta", flight: "BETA-206", fare: 752 },
]

const selectionCard = Effect.fnUntraced(function* (
  condition = () => Effect.succeed(true),
  records?: readonly { code: string; flight: string; fare: number }[],
  afterReserve: Effect.Effect<void> = Effect.void,
) {
  const plugins = yield* Plugin.Service
  const host = yield* PluginHost.make(plugins, ActionFollowupRuntime.Plugin.id)
  yield* ActionFollowupRuntime.Plugin.effect(host)
  const bus = yield* Bus.Service
  const tools = yield* Tool.Service
  const { id: sessionID } = yield* host.session.create()
  const received: Schema.JsonObject[] = []
  const source = "sample_choices"
  const action = "sample_reserve"
  const choose = records
    ? {
        kind: "invoke" as const, label: "Reserve", action, inputs: { code: "code" },
        record: { confirmation: { Flight: "flight", Fare: "fare" } },
      }
    : { kind: "invoke" as const, label: "Reserve second", action, inputs: { code: "rows.1.code" } }
  yield* plugins.activate([extension("sample-reservations", {
    actions: [{
      name: source, target: "list", description: "List choices", scope: "subagent", inputs: {},
      outputs: { rows: { type: "rows", is_displayable: true, filter_from_agent: true } },
      ...(records && { renderer: "choice" }),
      followups: {
        choose: { ...choose, available: condition },
        ...(!records && { missing: { ...choose, inputs: { code: "rows.2.code" } } }),
      },
    }, {
      name: action, target: "reserve", description: "Reserve a choice", scope: "subagent", invocation: "widget",
      confirmation: { title: "Reserve?", message: "Confirm the selected code." },
      inputs: { code: { type: "lightning__textType", is_required: true } },
      outputs: { receipt: { type: "text", is_displayable: true } },
    }],
    types: {
      rows: Schema.Array(Schema.Struct({
        code: Schema.String,
        flight: Schema.optionalKey(Schema.String),
        fare: Schema.optionalKey(Schema.Number),
      })),
      text: Schema.String,
    },
    renderers: {
      choice: {
        type: "rows", output: "rows", widget: "choice",
        collection: { path: "rows", key: "code", bindings: { code: "code", flight: "flight", fare: "fare" } },
      },
    },
    widgets: {
      choice: {
        format: "a2ui", version: "1.0",
        catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
        label: "Choices",
        body: [
          { id: "root", component: "Column", children: ["flight", "reserve"] },
          { id: "flight", component: "Text", text: { "@path": "/flight" } },
          { id: "reserve-label", component: "Text", text: "Reserve" },
          { id: "reserve", component: "Button", child: "reserve-label", action: {
            functionCall: { "@call": "runAction", args: { operation: "choose" } },
          } },
        ],
      },
    },
    targets: {
      list: () => Effect.succeed({ rows: records ?? [{ code: "one" }, { code: "two" }] }),
      reserve: (input) => Effect.sync(() => {
        received.push(input)
        return { receipt: input.code }
      }).pipe(Effect.tap(() => afterReserve)),
    },
  })])
  const subagent = { name: "sample.reservations", version: "v1" }
  const actions = [source, action]
  const publisher = yield* PluginHost.make(plugins, "sample-reservations")
  yield* publisher.experimental.subagent.register({
    ...subagent, description: "Sample reservations", instructions: "Show the choices.", actions,
  })
  const agents = yield* Agent.Service
  yield* agents.transform((editor) => {
    editor.update(Agent.defaultID, (agent) => { agent.mode = "primary" })
    editor.mountSubagents(Agent.defaultID, { [subagent.name]: subagent.version })
  })
  const context = { sessionID, agent: Agent.defaultID, subagent }
  const snapshot = yield* tools.snapshot(undefined, { actions: new Set(actions), context })
  expect(snapshot.definitions.map(({ name }) => name)).not.toContain(action)
  const messageID = SessionMessage.ID.create()
  const target = yield* tools.findAction(action, context)
  if (!target) return yield* Effect.die("Expected a mounted Widget Action")
  const direct = yield* tools.executeRegistered(target, { code: "forged" }, {
    ...context, messageID, id: Tool.CallID.make("direct"), progress: () => Effect.void,
  }).pipe(Effect.flip)
  expect(direct.message).toContain("requires a saved Widget selection")
  const callID = "saved-choices"
  const card = { sessionID, messageID, callID }
  const event = { sessionID, assistantMessageID: messageID }
  yield* bus.publish(SessionEvent.Step.Started, {
    ...event, agent: Agent.defaultID, model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }, started: 0,
  })
  yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id: callID, name: source })
  yield* bus.publish(SessionEvent.Tool.Called, { ...event, id: callID, input: {}, executed: true })
  const result = yield* snapshot.execute({
    ...card, agent: Agent.defaultID, call: { type: "tool-call", id: callID, name: source, input: {} },
  })
  expect(result.output).toEqual({})
  yield* bus.publish(SessionEvent.Tool.Success, {
    ...event, id: callID, metadata: result.metadata, content: [{ type: "text", text: "{}" }], executed: true,
  })
  const client = host.rpc(ActionFollowup.Definition)
  const request = { card, revision: callID, operation: "choose" }
  const invoke = (recordID: string, functionCallId: string, operation = request.operation) => ({
    card, revision: request.revision, recordID, version: "1.0" as const,
    callAgentFunction: {
      surfaceId: "offer-surface", functionCallId,
      callFunction: { "@call": "runAction", args: { operation } },
    },
  })
  return { client, card, request, received, host, invoke }
})

scoped.live("confirms the server-selected row, consumes the revision once and returns the saved receipt on reload", () =>
  Effect.gen(function* () {
    const { client, card, request, received, host } = yield* selectionCard()
    const forms = yield* Form.Service
    yield* host.tool.hook("execute.before", (event) => Effect.sync(() => {
      if (event.tool === "sample_reserve") event.input = { code: "rewritten" }
    }))
    expect((yield* client.get(card)).operations).toEqual([{ id: "choose", label: "Reserve second" }])
    expect(yield* client.run({ ...request, operation: "missing" }).pipe(Effect.flip)).toMatchObject({ type: "Rejected" })
    const other = yield* host.session.create()
    expect(yield* client.run({ ...request, card: { ...card, sessionID: other.id } }).pipe(Effect.flip))
      .toMatchObject({ type: "Unavailable" })
    const first = yield* openForm(client.run(request))
    expect(received).toEqual([])
    yield* forms.cancel(first.form.id)
    expect(yield* Fiber.join(first.fiber)).toBeNull()
    const forged = { ...request, action: "list", inputs: { code: "client-value" }, confirmed: true }
    const next = yield* openForm(client.run(forged))
    expect(next.form.metadata?.message).toContain("Reserve second\ncode: two")
    expect(yield* client.run(request).pipe(Effect.flip)).toMatchObject({ type: "Conflict" })
    expect(received).toEqual([])
    yield* forms.reply({ id: next.form.id, answer: { confirmed: true } })
    const receipt = yield* Fiber.join(next.fiber)
    expect(receipt).toMatchObject({ status: "completed", output: { outputs: { receipt: "two" } }, operations: [] })
    expect(receipt).toEqual(yield* client.get(card))
    expect(yield* client.run(request).pipe(Effect.flip)).toMatchObject({ type: "Conflict" })
    expect(received).toEqual([{ code: "two" }])
  }),
)

scoped.live("dispatches a reordered record through a correlated A2UI call and saves one confirmed receipt", () =>
  Effect.gen(function* () {
    const { client, card, received, host, invoke } = yield* selectionCard(undefined, reorderedChoices)
    const forms = yield* Form.Service
    expect((yield* client.get(card)).operations).toEqual([
      { id: "choose", label: "Reserve", recordIDs: ["offer-gamma", "offer-alpha", "offer-beta"] },
    ])
    expect(yield* client.callAgentFunction(invoke("outside-result", "unknown-row"))).toMatchObject({
      agentFunctionResponse: { functionCallId: "unknown-row", error: { code: "Rejected" } },
    })
    expect(yield* client.callAgentFunction(invoke("offer-gamma", "unknown-op", "undeclared"))).toMatchObject({
      agentFunctionResponse: { functionCallId: "unknown-op", error: { code: "InvalidOperation" } },
    })
    const wrongFunction = invoke("offer-gamma", "unknown-function")
    wrongFunction.callAgentFunction.callFunction["@call"] = "sample_reserve"
    expect(yield* client.callAgentFunction(wrongFunction)).toMatchObject({
      agentFunctionResponse: { functionCallId: "unknown-function", error: { code: "InvalidOperation" } },
    })
    const other = yield* host.session.create()
    expect(yield* client.callAgentFunction({
      ...invoke("offer-beta", "wrong-session"), card: { ...card, sessionID: other.id },
    })).toMatchObject({ agentFunctionResponse: { functionCallId: "wrong-session", error: { code: "Unavailable" } } })
    expect(received).toEqual([])

    const first = yield* openForm(client.callAgentFunction(invoke("offer-alpha", "cancel-alpha")))
    expect(first.form.metadata?.message).toContain("Flight: ALPHA-101\nFare: 981")
    yield* forms.cancel(first.form.id)
    expect(yield* Fiber.join(first.fiber)).toEqual({
      version: "1.0", agentFunctionResponse: { functionCallId: "cancel-alpha", value: null },
    })
    expect(received).toEqual([])

    const confirm = invoke("offer-beta", "confirm-beta")
    const forged = {
      ...confirm,
      callAgentFunction: { ...confirm.callAgentFunction, callFunction: {
        "@call": "runAction",
        args: { operation: "choose", action: "sample_choices", code: "offer-gamma", fare: 1 },
      } },
    }
    const next = yield* openForm(client.callAgentFunction(forged))
    expect(next.form.metadata).toMatchObject({ tool: { messageID: card.messageID, id: card.callID }, operation: "confirm" })
    expect(next.form.metadata?.message).toContain("Flight: BETA-206\nFare: 752")
    expect(yield* client.callAgentFunction(confirm)).toMatchObject({
      agentFunctionResponse: { functionCallId: "confirm-beta", error: { code: "Conflict" } },
    })
    expect(received).toEqual([])
    const reply = forms.reply({ id: next.form.id, answer: { confirmed: true } }).pipe(Effect.exit)
    const replies = yield* Effect.all([reply, reply], { concurrency: "unbounded" })
    expect(replies.map((reply) => reply._tag).sort()).toEqual(["Failure", "Success"])
    const completed = yield* Fiber.join(next.fiber)
    expect(completed).toMatchObject({
      version: "1.0",
      agentFunctionResponse: {
        functionCallId: "confirm-beta",
        value: { status: "completed", output: { outputs: { receipt: "offer-beta" } }, operations: [] },
      },
    })
    expect(completed.agentFunctionResponse).toMatchObject({ value: yield* client.get(card) })
    expect(yield* client.callAgentFunction(confirm)).toMatchObject({
      agentFunctionResponse: { functionCallId: "confirm-beta", error: { code: "Conflict" } },
    })
    expect(received).toEqual([{ code: "offer-beta" }])
    const sessions = yield* CoreSession.Service
    const rows = (yield* sessions.messages({ sessionID: card.sessionID, order: "asc" })).flatMap((message) =>
      message.metadata?.actionInteraction ? [message.metadata.actionInteraction] : [],
    )
    expect(rows).toEqual([
      expect.objectContaining({ kind: "result", source: card, output: { outputs: expect.anything(), view: expect.anything() } }),
      expect.objectContaining({ kind: "select", details: ["Flight: ALPHA-101", "Fare: 981"] }),
      expect.objectContaining({ kind: "form", form: first.form }),
      expect.objectContaining({ kind: "cancel", form: first.form }),
      expect.objectContaining({ kind: "select", details: ["Flight: BETA-206", "Fare: 752"] }),
      expect.objectContaining({ kind: "form", form: next.form }),
      expect.objectContaining({ kind: "confirm", form: next.form }),
      expect.objectContaining({ kind: "result", status: "completed", output: { outputs: { receipt: "offer-beta" } } }),
    ])
  }),
)

scoped.live("keeps an indeterminate booking outcome and reads it without redispatch", () =>
  Effect.gen(function* () {
    const { client, card, invoke, received } = yield* selectionCard(undefined, reorderedChoices, Effect.die("lost receipt"))
    const forms = yield* Form.Service
    const request = invoke("offer-beta", "book")
    const pending = yield* openForm(client.callAgentFunction(request))
    yield* forms.reply({ id: pending.form.id, answer: { confirmed: true } })
    yield* Fiber.join(pending.fiber).pipe(Effect.exit)
    expect(yield* client.get(card)).toMatchObject({ status: "unconfirmed", operations: [] })
    const sessions = yield* CoreSession.Service
    const history = yield* sessions.messages({ sessionID: card.sessionID, order: "asc" })
    expect(history.at(-1)).toMatchObject({ type: "system", metadata: {
      actionInteraction: { kind: "result", status: "unconfirmed", source: card },
    } })
    expect(yield* client.callAgentFunction(request)).toMatchObject({ agentFunctionResponse: { error: { code: "Conflict" } } })
    expect(received).toEqual([{ code: "offer-beta" }])
  }),
)

scoped.live("preserves an independent writer's durable claim made between the final check and dispatch", () =>
  Effect.gen(function* () {
    let competingClaim = Effect.void
    const { card, client, request, received } = yield* selectionCard(() => competingClaim.pipe(Effect.as(true)))
    const forms = yield* Form.Service
    const storage = yield* KV.Service
    const pending = yield* openForm(client.run(request))
    const key = "opencode.action-followup:" + JSON.stringify([card.sessionID, card.messageID, card.callID])
    const previous = Schema.decodeUnknownSync(Schema.JsonObject)(yield* storage.get(key))
    competingClaim = storage.replace(key, previous, { ...previous, revision: "other-worker", status: "running" })
      .pipe(Effect.tap((replaced) => Effect.sync(() => expect(replaced).toBe(true))), Effect.asVoid)
    yield* forms.reply({ id: pending.form.id, answer: { confirmed: true } })
    expect(yield* Fiber.join(pending.fiber).pipe(Effect.flip)).toMatchObject({ type: "Conflict" })
    expect(yield* client.get(card)).toMatchObject({ revision: "other-worker", status: "unconfirmed", operations: [] })
    expect(yield* client.run(request).pipe(Effect.flip)).toMatchObject({ type: "Conflict" })
    expect(received).toEqual([])
  }),
)

const deniedWidgetActions = new Set<string>()
const restricted = testEffect(makePluginTestLayer(Layer.mock(Permission.Service, {
  assertNotDenied: ({ action, resources }) => deniedWidgetActions.has(action)
    ? new Permission.BlockedError({ rules: [], permission: action, resources })
    : Effect.void,
  assert: () => Effect.void,
})).pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui,action_subagents"))))

restricted.live("checks both registrations again when permission changes during confirmation", () =>
  Effect.gen(function* () {
    const { client, card, invoke, received } = yield* selectionCard(undefined, reorderedChoices)
    const forms = yield* Form.Service
    for (const action of ["sample_choices", "sample_reserve"]) {
      const pending = yield* openForm(client.callAgentFunction(invoke("offer-beta", action)))
      deniedWidgetActions.add(action)
      yield* forms.reply({ id: pending.form.id, answer: { confirmed: true } })
      expect(yield* Fiber.join(pending.fiber)).toMatchObject({
        agentFunctionResponse: { functionCallId: action, error: { code: "PermissionDenied" } },
      })
      expect((yield* client.get(card)).operations).toEqual([])
      deniedWidgetActions.delete(action)
    }
    expect(received).toEqual([])
  }).pipe(Effect.ensuring(Effect.sync(() => deniedWidgetActions.clear()))),
)
scoped.live("rejects a selection whose condition becomes false during confirmation", () =>
  Effect.gen(function* () {
    let allowed = true
    const { client, card, invoke, received } = yield* selectionCard(() => Effect.sync(() => allowed), reorderedChoices)
    const forms = yield* Form.Service
    const original = yield* client.get(card)
    const pending = yield* openForm(client.callAgentFunction(invoke("offer-alpha", "condition")))

    allowed = false
    yield* forms.reply({ id: pending.form.id, answer: { confirmed: true } })

    expect(yield* Fiber.join(pending.fiber)).toMatchObject({
      agentFunctionResponse: { functionCallId: "condition", error: { code: "ConditionFailed" } },
    })
    expect(received).toHaveLength(0)
    expect(yield* client.get(card)).toEqual({ ...original, operations: [] })
  }),
)

const reviewer = {
  name: "sample.reviewer",
  version: "v1",
  description: "Review a calibration sample.",
  instructions: "Review only the supplied sample.",
  actions: [definition.name],
}

const prepareScopedReview = Effect.fnUntraced(function* () {
  const plugins = yield* Plugin.Service
  const tools = yield* Tool.Service
  const agents = yield* Agent.Service
  const forms = yield* Form.Service
  const host = yield* PluginHost.make(plugins, "setup-scoped-review")
  const received: Schema.JsonObject[] = []
  yield* host.session.create({ id: scopedSession, metadata: { revision: "R-1" } })
  yield* plugins.activate([{
    id: "scoped-review",
    revision: "1",
    effect: Effect.fnUntraced(function* (ctx) {
      yield* ctx.experimental.subagent.register(reviewer)
      yield* ctx.experimental.action.register({
        actions: [{
          ...definition,
          scope: "subagent",
          confirmation: { title: "Confirm review", message: "Confirm this sample review." },
          inputs: {
            sampleID: definition.inputs.sampleID,
            purpose: { type: "lightning__textType", is_required: true, is_user_input: true },
            optionalNote: { type: "lightning__textType", is_user_input: true },
            revision: { type: "sampleId", is_required: true, bind: ({ sessionMetadata }) => Effect.succeed(sessionMetadata?.revision) },
          },
        }],
        types,
        targets: {
          [definition.target]: (input) => Effect.sync(() => {
            received.push(input)
            return { receipt: { sampleID: input.sampleID, marker: "reviewed" }, note: "ok" }
          }),
        },
        widgets: { [definition.widget]: view },
      })
    }),
  }])
  yield* agents.transform((editor) => {
    editor.update(Agent.defaultID, (agent) => { agent.mode = "primary" })
    editor.mountSubagents(Agent.defaultID, { [reviewer.name]: reviewer.version })
  })
  const snapshot = yield* tools.snapshot(undefined, {
    actions: new Set(reviewer.actions),
    context: {
      sessionID: scopedSession,
      agent: Agent.defaultID,
      subagent: { name: reviewer.name, version: reviewer.version, bindings: { extra: "private-from-host" } },
    },
  })
  return { host, forms, agents, received, invoke: (input: Schema.JsonObject) => execute(snapshot, input) }
})

scoped.live("keeps input collection and confirmation on the same subagent call", () =>
  Effect.gen(function* () {
    const { forms, invoke, received } = yield* prepareScopedReview()
    const original = { sampleID: "CAL-57" }
    const selection = {
      action: definition.name,
      agent: Agent.defaultID,
      subagent: { name: reviewer.name, version: reviewer.version },
      tool: { messageID: "msg_action", id: "call_action" },
    }
    const collected = yield* openForm(invoke(original))
    expect(collected.form.sessionID).toBe(scopedSession)
    expect(collected.form.metadata).toMatchObject(selection)
    expect(collected.form.metadata?.subagent).toEqual(selection.subagent)
    expect(collected.form.fields.map((field) => field.key)).toEqual(["purpose"])
    expect(received).toEqual([])
    const invalid = yield* forms.reply({ id: collected.form.id, answer: { purpose: "" } }).pipe(Effect.flip)
    expect(invalid.message).toContain("purpose")
    expect(received).toEqual([])

    const confirmation = yield* openForm(
      forms.reply({ id: collected.form.id, answer: { purpose: "Quarterly review" } })
        .pipe(Effect.andThen(Fiber.join(collected.fiber))),
    )
    expect(confirmation.form.sessionID).toBe(scopedSession)
    expect(confirmation.form.metadata).toMatchObject({ ...selection, operation: "confirm" })
    expect(confirmation.form.metadata?.subagent).toEqual(selection.subagent)
    expect(received).toEqual([])
    yield* forms.reply({ id: confirmation.form.id, answer: { confirmed: true } })
    yield* Fiber.join(confirmation.fiber)
    expect(received).toEqual([{ ...original, purpose: "Quarterly review", revision: "R-1" }])
  }),
)

scoped.live("provides a saved result ID with the scoped Action's model projection", () =>
  Effect.gen(function* () {
    const { forms, invoke } = yield* prepareScopedReview()
    const approval = yield* openForm(invoke({ sampleID: "CAL-58", purpose: "Inspect the receipt" }))
    yield* forms.reply({ id: approval.form.id, answer: { confirmed: true } })
    const result = yield* Fiber.join(approval.fiber)
    const shownToModel = result.content[0]
    expect(shownToModel?.type).toBe("text")
    if (shownToModel?.type !== "text") return
    const outputs = { receipt: { sampleID: "CAL-58", marker: "reviewed" } }
    expect(result.output).toEqual(outputs)
    expect(JSON.parse(shownToModel.text)).toEqual({ resultId: expect.any(String), outputs })
    expect(result.metadata?.actionResult).toEqual({
      id: JSON.parse(shownToModel.text).resultId,
      types: { receipt: "receipt", note: "sampleId" },
    })
    expect(result.metadata?.actionOutput.outputs).toEqual({ ...outputs, note: "ok" })
  }),
)

scoped.live("keeps the bound input that was ready when confirmation opened", () =>
  Effect.gen(function* () {
    const { forms, host, invoke, received } = yield* prepareScopedReview()
    const input = { sampleID: "CAL-57", purpose: "Quarterly review" }
    const { form, fiber } = yield* openForm(invoke(input))
    expect(form.metadata?.operation).toBe("confirm")
    expect(received).toEqual([])
    yield* host.session.update({ sessionID: scopedSession, metadata: { revision: "R-2" } })
    yield* forms.reply({ id: form.id, answer: { confirmed: true } })
    const replay = yield* forms.reply({ id: form.id, answer: { confirmed: true } }).pipe(Effect.flip)
    expect(replay._tag).toBe("Form.AlreadySettledError")
    yield* Fiber.join(fiber)
    expect(received).toEqual([{ ...input, revision: "R-1" }])
  }),
)

scoped.live("rejects collected input before asking a removed subagent for approval", () =>
  Effect.gen(function* () {
    const { forms, agents, invoke, received } = yield* prepareScopedReview()
    const collected = yield* openForm(invoke({ sampleID: "CAL-57" }))
    yield* agents.transform((editor) => editor.mountSubagents(Agent.defaultID, {}))
    const resumed = yield* openForm(
      forms.reply({ id: collected.form.id, answer: { purpose: "Quarterly review" } })
        .pipe(Effect.andThen(Fiber.join(collected.fiber))),
    ).pipe(Effect.result)
    expect(resumed._tag).toBe("Failure")
    if (resumed._tag === "Failure") expect(resumed.failure.message).toContain("outside the host's subagent scope")
    expect(yield* forms.list({ sessionID: scopedSession })).toEqual([])
    expect(received).toEqual([])
  }),
)

it.live("advertises an Action only for an eligible session and rechecks captured calls against current policy", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const sessionID = Session.ID.make("ses_action")
    const agent = Agent.ID.make("build")
    const host = yield* PluginHost.make(plugins, "setup-action-session")
    yield* host.session.create({ id: sessionID, metadata: { workspace: "lab:ses_action" } })
    const eligible = new Set([sessionID])
    const received: Schema.JsonObject[] = []
    const action = {
      ...definition,
      available: ({ sessionID }) => Effect.sync(() => eligible.has(sessionID)),
      inputs: {
        ...definition.inputs,
        workspace: {
          type: "sampleId",
          is_required: true,
          is_user_input: true,
          bind: ({ sessionMetadata }) =>
            Effect.succeed(typeof sessionMetadata?.workspace === "string" ? sessionMetadata.workspace : undefined),
        },
      },
    } satisfies Definition

    yield* plugins.activate([
      extension("session-action", {
        actions: [action],
        types,
        widgets: { [definition.widget]: view },
        targets: {
          [action.target]: (input) => Effect.sync(() => {
            received.push(input)
            return { receipt: { sampleID: input.sampleID, marker: "ok" }, note: "ok" }
          }),
        },
      }),
    ])

    const request = { context: { sessionID, agent } }
    const active = yield* tools.snapshot(undefined, request)
    expect(active.definitions.find((entry) => entry.name === action.name)?.inputSchema).toMatchObject({
      properties: { sampleID: { type: "string" } },
      required: ["sampleID"],
    })
    expect(active.definitions.find((entry) => entry.name === action.name)?.inputSchema.properties).not.toHaveProperty("workspace")
    const other = yield* tools.snapshot(undefined, { context: { agent, sessionID: Session.ID.make("ses_other") } })
    expect(other.definitions.map((entry) => entry.name)).not.toContain(action.name)
    yield* execute(active, { sampleID: "CAL-28", workspace: "model-supplied" })
    expect(received).toEqual([{ sampleID: "CAL-28", workspace: "lab:ses_action" }])

    eligible.delete(sessionID)
    const next = yield* tools.snapshot(undefined, request)
    expect(next.definitions.map((entry) => entry.name)).not.toContain(action.name)
    const stale = yield* execute(active, { sampleID: "CAL-29" }).pipe(Effect.flip)
    expect(stale.message).toContain("not currently available")
    expect(received).toHaveLength(1)
  }),
)

it.live("never substitutes model input for an absent optional binding", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const host = yield* PluginHost.make(plugins, "setup-action-session")
    yield* host.session.create({ id: Session.ID.make("ses_action") })
    const received: Schema.JsonObject[] = []
    const action = {
      name: "bound_only",
      description: "Inspect the bound workspace if present.",
      target: "local://bound-only",
      inputs: { workspace: { type: "sampleId", bind: () => Effect.undefined } },
      outputs: {},
    } satisfies Definition
    yield* plugins.activate([
      extension("bound-only", {
        actions: [action],
        types,
        targets: {
          [action.target]: (input) => Effect.sync(() => {
            received.push(input)
            return {}
          }),
        },
      }),
    ])
    yield* execute(yield* tools.snapshot(), { workspace: "model-supplied" }, action.name)
    expect(received).toEqual([{}])
  }),
)

it.live("collects only missing or invalid required input and runs the target once on a valid answer", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const forms = yield* Form.Service
    const calls: Schema.JsonObject[] = []
    const schedule = {
      ...definition,
      name: "schedule_inspection",
      inputs: {
        station: { type: "lightning__textType", is_required: true, is_user_input: true },
        visitDate: { type: "lightning__dateType", title: "Visit date", is_required: true, is_user_input: true },
        duration: { type: "lightning__numberType", is_required: true, is_user_input: true },
        attempts: { type: "lightning__integerType", is_required: true, is_user_input: true },
        confirmed: { type: "lightning__booleanType", is_required: true, is_user_input: true },
        comment: { type: "lightning__textType", is_user_input: true },
        tenant: { type: "sampleId", is_required: true },
      },
    } satisfies Definition
    yield* plugins.activate([
      extension("standard-action-input", {
        types,
        targets: {
          [schedule.target]: (input) =>
            Effect.sync(() => {
              calls.push(input)
              return { receipt: { sampleID: "inspection", marker: "scheduled" }, note: "ok" }
            }),
        },
        widgets: { [definition.widget]: view },
        actions: [schedule],
      }),
    ])

    const snapshot = yield* tools.snapshot()
    const invoke = (input: unknown) => execute(snapshot, input, schedule.name)
    const advertised = snapshot.definitions.find((tool) => tool.name === schedule.name)
    expect(advertised?.inputSchema).toMatchObject({
      properties: { visitDate: { type: "string" } },
      required: ["tenant"],
    })
    const known = { station: "station 4", tenant: "north", duration: 1.5, attempts: 2, confirmed: false }
    const { form, fiber: partial } = yield* openForm(invoke(known))
    expect(form.fields).toEqual([expect.objectContaining({ key: "visitDate", title: "Visit date", format: "date" })])
    expect(calls).toEqual([])
    const invalid = yield* forms.reply({ id: form.id, answer: { visitDate: "2027-02-29" } }).pipe(Effect.flip)
    expect(invalid.message).toContain("visitDate")
    expect(yield* forms.state(form.id)).toEqual({ status: "pending" })
    expect(calls).toEqual([])
    const answer = { id: form.id, answer: { visitDate: "2028-02-29" } }
    yield* forms.reply(answer)
    expect((yield* forms.reply(answer).pipe(Effect.flip))._tag).toBe("Form.AlreadySettledError")
    yield* Fiber.join(partial)
    expect(calls).toEqual([{ ...known, ...answer.answer }])

    const complete = { ...known, visitDate: "2027-05-12", comment: "before noon" }
    yield* invoke(complete)
    expect(yield* forms.list()).toEqual([])
    expect(calls).toEqual([{ ...known, ...answer.answer }, complete])

    const { form: correction, fiber: wrong } = yield* openForm(invoke({ ...known, visitDate: 42 }))
    expect(correction.fields.map((field) => field.key)).toEqual(["visitDate"])
    expect(calls).toHaveLength(2)
    yield* forms.reply({ id: correction.id, answer: { visitDate: "2027-05-14" } })
    yield* Fiber.join(wrong)
    expect(calls[2]).toEqual({ ...known, visitDate: "2027-05-14" })

    const { form: cancelled, fiber: dismissed } = yield* openForm(
      invoke(known).pipe(Effect.catchDefect((error) => Effect.succeed(error))),
    )
    yield* forms.cancel(cancelled.id)
    expect(yield* Fiber.join(dismissed)).toMatchObject({ message: expect.stringContaining("cancelled") })
    const forbidden = yield* invoke({ station: known.station }).pipe(Effect.flip)
    expect(forbidden.message).toContain("tenant")
    const badOptional = yield* invoke({ ...known, comment: 42 }).pipe(Effect.flip)
    expect(badOptional.message).toEndWith("comment")
    expect(yield* forms.list()).toEqual([])
    expect(calls).toHaveLength(3)

    const { form: numeric, fiber: typed } = yield* openForm(invoke({
      station: "station 4", tenant: "north", visitDate: "2027-05-14",
    }))
    expect(numeric.fields.map(({ type }) => type)).toEqual(["number", "integer", "boolean"])
    const values = { duration: 2.5, attempts: 3, confirmed: false }
    yield* forms.reply({ id: numeric.id, answer: values })
    yield* Fiber.join(typed)
    expect(calls[3]).toEqual({ ...known, ...values, visitDate: "2027-05-14" })
  }),
)

it.live("waits for explicit business confirmation, and rechecks availability after the user decides", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const forms = yield* Form.Service
    const received: Schema.JsonObject[] = []
    const host = yield* PluginHost.make(plugins, "setup-action-session")
    yield* host.session.create({ id: Session.ID.make("ses_action") })
    let available = true
    const action = {
      ...definition,
      available: () => Effect.sync(() => available),
      confirmation: { title: "Confirm publication", message: "Publish the reviewed calibration report." },
    } satisfies Definition
    yield* plugins.activate([
      extension("confirm-action", {
        actions: [action],
        types,
        widgets: { [definition.widget]: view },
        targets: {
          [action.target]: (input) => Effect.sync(() => {
            received.push(input)
            return { receipt: { sampleID: input.sampleID, marker: "published" }, note: "ok" }
          }),
        },
      }),
    ])

    const snapshot = yield* tools.snapshot(undefined, {
      context: { sessionID: Session.ID.make("ses_action"), agent: Agent.ID.make("build") },
    })
    const supplied = { sampleID: "CAL-28", confirmed: true }
    const progress: Tool.Metadata[] = []
    const approval = yield* openForm(snapshot.execute({
      sessionID: Session.ID.make("ses_action"),
      agent: Agent.defaultID,
      messageID: SessionMessage.ID.make("msg_action"),
      call: { type: "tool-call", id: "call_action", name: action.name, input: supplied },
      progress: (update) => Effect.sync(() => progress.push(update)).pipe(Effect.asVoid),
    }))
    expect(approval.form.title).toBe("Confirm publication")
    expect(approval.form.metadata).toMatchObject({ kind: "action", operation: "confirm", action: action.name })
    expect(progress).toEqual([{ actionOutput: { outputs: {} } }])
    expect(received).toEqual([])
    const permission = { id: approval.form.id, answer: { confirmed: true } }
    yield* forms.reply(permission)
    expect((yield* forms.reply(permission).pipe(Effect.flip))._tag).toBe("Form.AlreadySettledError")
    yield* Fiber.join(approval.fiber)
    expect(received).toEqual([{ sampleID: "CAL-28" }])

    const cancel = yield* openForm(execute(snapshot, supplied).pipe(
      Effect.catchDefect((error) => error instanceof Form.CancelledError ? Effect.succeed(error) : Effect.die(error)),
    ))
    yield* forms.cancel(cancel.form.id)
    expect(yield* Fiber.join(cancel.fiber)).toBeInstanceOf(Form.CancelledError)

    const refusal = yield* openForm(execute(snapshot, supplied).pipe(
      Effect.catchDefect((error) => error instanceof Form.CancelledError ? Effect.succeed(error) : Effect.die(error)),
    ))
    yield* forms.reply({ id: refusal.form.id, answer: { confirmed: false } })
    expect(yield* Fiber.join(refusal.fiber)).toBeInstanceOf(Form.CancelledError)

    const expired = yield* openForm(execute(snapshot, supplied).pipe(Effect.flip))
    available = false
    yield* forms.reply({ id: expired.form.id, answer: { confirmed: true } })
    expect((yield* Fiber.join(expired.fiber)).message).toContain("not currently available")
    expect(received).toHaveLength(1)
  }),
)

it.live("reuses a named Editor for two Actions and validates the complete nested object before settling", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const forms = yield* Form.Service
    const calls: Array<{ action: string; input: Schema.JsonObject }> = []
    const booking = bookingType.mapFields((fields) => ({
      ...fields,
      preferences: Schema.Struct({ ownerID: Schema.String, label: Schema.optionalKey(Schema.String) }),
    }))
    const names = ["record_calibration", "review_calibration"] as const
    const actions = names.map((name) => ({
      ...definition,
      name,
      target: "local://" + name,
      inputs: { booking: { type: "calibrationBooking", is_required: true, is_user_input: true } },
    }))
    yield* plugins.activate([
      extension("named-action-input", {
        types: { ...types, calibrationBooking: booking },
        editors: {
          calibrationBooking: {
            lightningDesktopGenAi: {
              ...bookingEditor,
              fields: [
                ...bookingEditor.fields,
                { path: ["preferences", "label"], type: "lightning__textType", title: "Label" },
              ],
            },
            lightningMobile: {
              definition: "fixture/mobile-editor",
              title: "Mobile editor",
              fields: [{ path: ["facility"], type: "lightning__textType", title: "Other facility", required: true }],
            },
          },
        },
        targets: Object.fromEntries(actions.map(({ name, target }) => [
          target,
          (input: Schema.JsonObject) => Effect.sync(() => {
            calls.push({ action: name, input })
            return { receipt: { sampleID: "calibration", marker: name }, note: "ok" }
          }),
        ])),
        widgets: { [definition.widget]: view },
        actions,
      }),
    ])

    const snapshot = yield* tools.snapshot()
    const known = { facility: " North Lab ", memo: " ", slot: { code: "CAL-418", duration: 40 }, preferences: { ownerID: "crew-4" } }
    for (const [index, { name }] of actions.entries()) {
      expect(snapshot.definitions.find((tool) => tool.name === name)?.inputSchema).toMatchObject({
        properties: { booking: { properties: { slot: { required: ["duration"] } } } },
      })
      const { form, fiber } = yield* openForm(execute(snapshot, { booking: known }, name))
      expect(form.title).toBe("Calibration booking")
      expect(form.metadata?.editor).toEqual({ channel: "lightningDesktopGenAi", definition: "fixture/calibration-booking-editor" })
      expect(form.fields).toEqual([
        expect.objectContaining({ key: "booking.facility", default: " North Lab " }),
        expect.objectContaining({ key: "booking.memo", default: " " }),
        expect.objectContaining({ key: "booking.slot.visitDate", format: "date" }),
        expect.objectContaining({ key: "booking.slot.code", default: "CAL-418" }),
        expect.objectContaining({ key: "booking.preferences.label" }),
      ])
      expect(calls).toHaveLength(index)
      const answer = {
        "booking.facility": index ? "South Lab" : " North Lab ",
        "booking.memo": " ",
        "booking.slot.visitDate": "2027-06-06",
        "booking.slot.code": "wrong",
      }
      expect((yield* forms.reply({ id: form.id, answer }).pipe(Effect.flip)).message).toEndWith("booking.slot.code")
      expect(yield* forms.state(form.id)).toEqual({ status: "pending" })
      expect(calls).toHaveLength(index)
      yield* forms.reply({ id: form.id, answer: { ...answer, "booking.slot.code": "CAL-501" } })
      yield* Fiber.join(fiber)
      expect(calls[index]).toEqual({
        action: name,
        input: { booking: {
          facility: answer["booking.facility"],
          memo: " ",
          slot: { code: "CAL-501", visitDate: "2027-06-06", duration: 40 },
          preferences: known.preferences,
        } },
      })
    }
    const unavailable = yield* execute(snapshot, { booking: { facility: "North Lab" } }, names[0]).pipe(Effect.flip)
    expect(unavailable.message).toEndWith("booking.slot.duration")
    const missingOwner = yield* execute(snapshot, {
      booking: { facility: "North Lab", slot: { code: "CAL-418", visitDate: "2027-06-06", duration: 40 } },
    }, names[0]).pipe(Effect.flip)
    expect(missingOwner.message).toEndWith("booking.preferences.ownerID")
    expect(yield* forms.list()).toEqual([])
    expect(calls).toHaveLength(2)
  }),
)

it.live("collects typed Action Editor choices and preserves valid selections from a draft", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const forms = yield* Form.Service
    const received: Schema.JsonObject[] = []
    const action = {
      ...definition,
      name: "record_delivery",
      inputs: { choice: { type: "deliveryChoice", is_required: true, is_user_input: true } },
    } satisfies Definition
    const methods = [{ value: "standard", label: "Standard delivery" }, { value: "express", label: "Express delivery" }]
    const channels = [{ value: "email", label: "Mail notice" }, { value: "sms", label: "Text notice" }]

    yield* plugins.activate([
      extension("delivery-choice", {
        actions: [action],
        types: {
          ...types,
          deliveryChoice: Schema.Struct({
            reference: Schema.NonEmptyString,
            method: Schema.String,
            channels: Schema.Array(Schema.String),
            extras: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
          }),
        },
        editors: {
          deliveryChoice: {
            lightningDesktopGenAi: {
              definition: "fixture/delivery-editor",
              title: "Delivery choices",
              fields: [
                { path: ["method"], type: "select", title: "Delivery method", required: true, options: methods },
                { path: ["channels"], type: "multiselect", title: "Notices", required: true, options: channels },
                { path: ["extras"], type: "multiselect", title: "Optional notices", options: channels },
              ],
            },
          },
        },
        targets: {
          [action.target]: (input) => Effect.sync(() => {
            received.push(input)
            return { receipt: { sampleID: "delivery", marker: "recorded" }, note: "ok" }
          }),
        },
        widgets: { [definition.widget]: view },
      }),
    ])

    const snapshot = yield* tools.snapshot()
    expect(snapshot.definitions.find((tool) => tool.name === action.name)).toBeDefined()

    const sessions = yield* CoreSession.Service
    const owner = yield* PluginHost.make(plugins, "delivery-choice")
    const { id: sessionID } = yield* owner.session.create()
    const messageID = SessionMessage.ID.create()
    const bus = yield* Bus.Service
    const event = { sessionID, assistantMessageID: messageID }
    yield* bus.publish(SessionEvent.Step.Started, {
      ...event, agent: Agent.defaultID, model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }, started: 0,
    })
    const open = Effect.fnUntraced(function* (method: string, channels: Schema.Json) {
      const id = Tool.CallID.make(crypto.randomUUID())
      const input = { choice: { reference: "delivery-47", method, channels } }
      yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id, name: action.name })
      yield* bus.publish(SessionEvent.Tool.Called, { ...event, id, input, executed: true })
      return yield* openForm(snapshot.execute({
        sessionID, messageID, agent: Agent.defaultID, call: { type: "tool-call", id, name: action.name, input },
      }))
    })
    const { form, fiber } = yield* open("standard", ["sms", 42, "undeclared", "sms"])
    expect(form.fields).toEqual([
      { key: "choice.method", title: "Delivery method", type: "string", required: true, options: methods, default: "standard" },
      { key: "choice.channels", title: "Notices", type: "multiselect", required: true, options: channels, default: ["sms"] },
      { key: "choice.extras", title: "Optional notices", type: "multiselect", required: false, options: channels },
    ])
    expect(received).toEqual([])

    const answer = { "choice.method": "express", "choice.channels": ["email", "sms"] }
    for (const invalid of [
      { ...answer, "choice.method": "unknown" },
      { ...answer, "choice.channels": ["email", "unknown"] },
      { ...answer, "choice.channels": ["email", "email"] },
      { ...answer, "choice.channels": [] },
    ]) {
      expect((yield* forms.reply({ id: form.id, answer: invalid }).pipe(Effect.flip)).message).toContain("choice.")
      expect(yield* forms.state(form.id)).toEqual({ status: "pending" })
      expect(received).toEqual([])
    }

    yield* forms.reply({ id: form.id, answer })
    yield* Fiber.join(fiber)
    expect(received).toEqual([{ choice: { reference: "delivery-47", method: "express", channels: ["email", "sms"] } }])

    const saved = (yield* sessions.messages({ sessionID, type: "user" })).map((message) => message.metadata?.actionInteraction)
    expect(saved).toEqual([expect.objectContaining({ kind: "submit", form, answer })])
    expect(JSON.stringify(saved)).not.toContain("delivery-47")

    const outside = yield* open("unknown", ["email"])
    expect(outside.form.fields).toEqual([
      expect.not.objectContaining({ default: "unknown" }),
      expect.objectContaining({ default: ["email"] }),
      expect.objectContaining({ key: "choice.extras" }),
    ])
    expect(received).toHaveLength(1)
    yield* forms.reply({ id: outside.form.id, answer })
    yield* Fiber.join(outside.fiber)

    yield* execute(snapshot, { choice: { reference: "delivery-47", method: "standard", channels: ["sms"] } }, action.name)
    expect(yield* forms.list()).toEqual([])
    expect(received.at(-1)).toEqual({ choice: { reference: "delivery-47", method: "standard", channels: ["sms"] } })
    expect(received).toHaveLength(3)
  }),
)

it.live("registers Actions as ordinary scoped tools and restores a shadowed registration on unload", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const calls: Array<{ input: Schema.JsonObject; target: string }> = []
    const target = (marker: string) => (input: Schema.JsonObject) =>
      Effect.sync(() => {
        calls.push({ input, target: marker })
        return { receipt: { sampleID: input.sampleID, marker }, note: "user-only" }
      })
    const catalog = {
      types,
      targets: { "local://primary": target("primary"), "local://backup": target("backup") },
      widgets: { [definition.widget]: view },
      actions: [definition],
    } satisfies Catalog
    const first = extension("first-test-action", catalog)
    const override = extension("second-test-action", {
      ...catalog,
      actions: [{ ...definition, target: "local://backup" }],
    })

    expect((yield* tools.snapshot()).definitions.some((tool) => tool.name === definition.name)).toBe(false)
    yield* plugins.activate([first, override])
    const snapshot = yield* tools.snapshot()
    expect(snapshot.definitions.filter((tool) => tool.name === definition.name)).toEqual([
      expect.objectContaining({
        name: definition.name,
        description: definition.description,
        inputSchema: expect.objectContaining({
          properties: { sampleID: expect.objectContaining({ type: "string" }) },
          required: ["sampleID"],
        }),
        outputSchema: expect.objectContaining({ required: ["receipt"] }),
      }),
    ])
    const invalid = yield* execute(snapshot, { sampleID: 42 }).pipe(Effect.flip)
    expect(invalid.message).toContain("sampleID")
    expect(calls).toEqual([])

    const input = { sampleID: "sample-4" }
    const receipt = { ...input, marker: "backup" }
    const result = yield* execute(snapshot, input)
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ receipt }) }])
    expect(result.output).toEqual({ receipt })
    expect(result.metadata?.actionOutput).toEqual({
      view: { ...view, id: definition.widget },
      outputs: { receipt, note: "user-only" },
    })
    expect(calls).toEqual([{ input, target: "backup" }])

    yield* plugins.activate([first])
    yield* execute(yield* tools.snapshot(), input)
    expect(calls).toEqual([{ input, target: "backup" }, { input, target: "primary" }])

    yield* plugins.activate([])
    expect((yield* tools.snapshot()).definitions.some((tool) => tool.name === definition.name)).toBe(false)
  }),
)

it.live("resolves a late-registered Widget only in the producer's Location", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const consumer = extension("widget-consumer", {
      actions: [definition],
      types,
      targets: {
        [definition.target]: (input) =>
          Effect.succeed({ receipt: { sampleID: input.sampleID, marker: "consumer" }, note: "user-only" }),
      },
    })
    const producer = extension("widget-producer", {
      actions: [],
      types: {},
      targets: {},
      widgets: { [definition.widget]: view },
    })

    yield* plugins.activate([consumer])
    const snapshot = yield* tools.snapshot()
    const input = { sampleID: "sample-49" }
    const missing = { stage: "widget", path: `widgets.${definition.widget}` }
    expect((yield* execute(snapshot, input)).metadata?.actionDiagnostic).toEqual(missing)

    yield* plugins.activate([consumer, producer])
    const result = yield* execute(snapshot, input)
    expect(result.metadata?.actionDiagnostic).toBeUndefined()
    expect(result.metadata?.actionOutput).toEqual({
      view: { ...view, id: definition.widget },
      outputs: { receipt: { ...input, marker: "consumer" }, note: "user-only" },
    })

    yield* Effect.gen(function* () {
      const otherPlugins = yield* Plugin.Service
      const otherTools = yield* Tool.Service
      yield* otherPlugins.activate([consumer])
      const result = yield* execute(yield* otherTools.snapshot(), input)
      expect(result.metadata?.actionDiagnostic).toEqual(missing)
    }).pipe(Effect.provide(Layer.fresh(actionLayer)))

    yield* plugins.activate([consumer])
    expect((yield* execute(snapshot, input)).metadata?.actionDiagnostic).toEqual(missing)
  }),
)

it.live("saves an A2UI Widget with only its bound user-visible Action data", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const { widget, ...action } = definition
    const receipt = {
      label: "Sample receipt",
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      body: [{ id: "root", component: "Text", text: { "@path": "/reference" } }],
    } as const
    const rendered = {
      ...action,
      renderer: "sample/receipt-renderer",
      outputs: {
        ...action.outputs,
        internal: { type: "sampleId" },
        hidden: { type: "sampleId", filter_from_agent: true },
      },
    } satisfies Definition
    const renderer = { type: "receipt", output: "receipt", widget }
    yield* plugins.activate([
      extension("a2ui-receipt", {
        actions: [
          rendered,
          { ...rendered, name: "bind_model_only", renderer: "sample/model-only" },
          { ...rendered, name: "bind_hidden", renderer: "sample/hidden" },
        ],
        types,
        targets: {
          [action.target]: () => Effect.succeed({
            receipt: { sampleID: "REF-87", marker: "visible" },
            note: "not bound to this card",
            internal: "model only",
            hidden: "hidden from both",
          }),
        },
        widgets: { [widget]: receipt },
        renderers: {
          "sample/receipt-renderer": { ...renderer, bindings: { reference: "receipt.sampleID" } },
          "sample/model-only": { ...renderer, bindings: { reference: "internal" } },
          "sample/hidden": { ...renderer, bindings: { reference: "hidden" } },
        },
      }),
    ])
    const snapshot = yield* tools.snapshot()
    const input = { sampleID: "REF-87" }
    const result = yield* execute(snapshot, input)
    const saved = Schema.decodeUnknownSync(ActionOutput.Presentation)(result.metadata?.actionOutput)
    expect(saved.view).toEqual({ ...receipt, id: widget, output: "receipt", attributes: { reference: "REF-87" } })
    expect(saved.outputs).toEqual({ receipt: { sampleID: "REF-87", marker: "visible" }, note: "not bound to this card" })
    expect(result.output).toEqual({ receipt: { sampleID: "REF-87", marker: "visible" }, internal: "model only" })
    for (const name of ["bind_model_only", "bind_hidden"]) {
      const rejected = yield* execute(snapshot, input, name)
      expect(rejected.output).toEqual(result.output)
      expect(rejected.content).toEqual(result.content)
      expect(rejected.metadata).toEqual({
        actionOutput: { outputs: saved.outputs },
        actionDiagnostic: { stage: "renderer", path: `widgets.${widget}.bindings.reference` },
      })
    }
  }),
)

it.live("saves ordered A2UI records and result identity from a registered collection renderer", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const widget = {
      label: "Sample record",
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      body: [{ id: "root", component: "Text", text: { "@path": "/caption" } }],
    } as const
    const collection = {
      path: "receipt.rows",
      key: "code",
      bindings: { caption: "description" },
    }
    yield* plugins.activate([
      extension("collection-sample", {
        actions: [{ ...definition, renderer: "sample/collection" }],
        types: {
          ...types,
          receipt: Schema.Struct({ rows: Schema.Array(Schema.Struct({ code: Schema.String, description: Schema.String })) }),
        },
        targets: {
          [definition.target]: ({ sampleID }) => Effect.succeed({
            receipt: { rows: sampleID === "empty" ? [] : [
              { code: "r3", description: "USER-THREE" },
              { code: "r1", description: "USER-ONE" },
              { code: "r2", description: "USER-TWO" },
            ] },
            note: "USER-NOTE",
          }),
        },
        widgets: { [definition.widget]: widget },
        renderers: {
          "sample/collection": { type: "receipt", output: "receipt", widget: definition.widget, collection },
        },
      }),
    ])
    const snapshot = yield* tools.snapshot()
    const result = yield* execute(snapshot, { sampleID: "many" })
    expect(result.metadata?.actionResult).toMatchObject({ id: expect.stringMatching(/^result_/), automatic: true })
    expect(result.metadata?.actionOutput.view).toMatchObject({
      id: definition.widget,
      records: [
        { id: "r3", attributes: { caption: "USER-THREE" } },
        { id: "r1", attributes: { caption: "USER-ONE" } },
        { id: "r2", attributes: { caption: "USER-TWO" } },
      ],
    })
    const empty = yield* execute(snapshot, { sampleID: "empty" })
    expect(empty.metadata?.actionOutput.view).toMatchObject({ id: definition.widget, records: [] })
  }),
)

it.live("renders a local Widget with a component registered by another plugin", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const component = "library/status"
    const consumer = extension("component-consumer", {
      actions: [definition],
      types,
      targets: {
        [definition.target]: (input) =>
          Effect.succeed({ receipt: { sampleID: input.sampleID, marker: "consumer" }, note: "user-only" }),
      },
      widgets: {
        [definition.widget]: {
          label: "Consumer receipt",
          body: { definition: component, attributes: { label: "{!$attrs.receipt.sampleID}" } },
        },
      },
    })
    const producer = extension("component-producer", {
      actions: [],
      types: {},
      targets: {},
      components: { [component]: { renderer: "badge", attributes: { label: { required: true } } } },
    })
    const decode = Schema.decodeUnknownSync(Schema.Struct({ view: ActionOutput.View, outputs: Schema.JsonObject }))
    const render = (value: unknown) => {
      const { view, outputs } = decode(value)
      if (view.format === "a2ui") throw new Error("Expected an HXL Widget")
      return Widget.render(view.id, view.body, outputs, view.components)
    }

    yield* plugins.activate([consumer, producer])
    const snapshot = yield* tools.snapshot()
    const result = yield* execute(snapshot, { sampleID: "consumer-49" })
    const saved = JSON.stringify(decode(result.metadata?.actionOutput))
    expect(render(JSON.parse(saved))).toMatchObject({ renderer: "badge", attributes: { label: "consumer-49" } })

    yield* plugins.activate([consumer])
    const next = yield* execute(snapshot, { sampleID: "consumer-50" })
    expect(() => render(next.metadata?.actionOutput)).toThrow("Unregistered component")
    expect(render(JSON.parse(saved))).toMatchObject({ renderer: "badge", attributes: { label: "consumer-49" } })
  }),
)

it.live("prefers the Action and Widget catalogs for their own resource names", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const component = "library/status"
    const sharedWidget = "library/shared-receipt"
    const body = { definition: component, attributes: { label: "{!$attrs.receipt.sampleID}" } }
    const consumer = extension("local-resources", {
      actions: [definition, { ...definition, name: "inspect_shared", widget: sharedWidget }],
      types,
      targets: {
        [definition.target]: (input) =>
          Effect.succeed({ receipt: { sampleID: input.sampleID, marker: "consumer" }, note: "user-only" }),
      },
      widgets: { [definition.widget]: { label: "Consumer receipt", body } },
      components: { [component]: { renderer: "text", attributes: { label: {} } } },
    })
    const producer = extension("shared-resources", {
      actions: [],
      types: {},
      targets: {},
      widgets: {
        [definition.widget]: { label: "Other receipt", body },
        [sharedWidget]: { label: "Library receipt", body },
      },
      components: { [component]: { renderer: "badge", attributes: { label: {} } } },
    })

    yield* plugins.activate([consumer, producer])
    const snapshot = yield* tools.snapshot()
    const input = { sampleID: "sample-49" }
    const local = yield* execute(snapshot, input)
    expect(local.metadata?.actionOutput).toMatchObject({
      view: { label: "Consumer receipt", components: { [component]: { renderer: "text" } } },
    })
    const shared = yield* execute(snapshot, input, "inspect_shared")
    expect(shared.metadata?.actionOutput).toMatchObject({
      view: { label: "Library receipt", components: { [component]: { renderer: "badge" } } },
    })
  }),
)

it.live("stops resolving resources from a disposed catalog on a captured Action", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const host = yield* PluginHost.make(plugins, "resource-registration")
    const targets = {
      [definition.target]: (input: Schema.JsonObject) =>
        Effect.succeed({ receipt: { sampleID: input.sampleID, marker: "owned" }, note: "user-only" }),
    }
    const registration = yield* host.experimental.action.register({
      actions: [definition],
      types,
      targets,
      widgets: { [definition.widget]: view },
    })
    const shared = { ...definition, name: "inspect_shared_receipt" }
    yield* plugins.activate([extension("resource-client", { actions: [shared], types, targets })])
    const snapshot = yield* tools.snapshot()
    const input = { sampleID: "sample-49" }
    const saved = yield* execute(snapshot, input)
    expect(saved.metadata?.actionOutput).toHaveProperty("view.id", definition.widget)
    expect((yield* execute(snapshot, input, shared.name)).metadata?.actionOutput).toHaveProperty("view.id", definition.widget)

    yield* registration.dispose
    const missing = { stage: "widget", path: `widgets.${definition.widget}` }
    const current = yield* execute(snapshot, input)
    expect(current.metadata?.actionDiagnostic).toEqual(missing)
    expect(current.metadata?.actionOutput).not.toHaveProperty("view")
    expect((yield* execute(snapshot, input, shared.name)).metadata?.actionDiagnostic).toEqual(missing)
    expect(saved.metadata?.actionOutput).toHaveProperty("view.id", definition.widget)
  }),
)

it.live("skips Actions with unresolved references and rejects invalid results from a registered target", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const received: Schema.JsonObject[] = []

    yield* plugins.activate([
      extension("invalid-action-catalog", {
        types: {
          ...types,
          counts: Schema.Record(Schema.String, Schema.Number),
          failingCodec: Schema.String.check(Schema.makeFilter(() => { throw new Error("PRIVATE_CODEC_VALUE") })),
        },
        targets: {
          [definition.target]: (input) =>
            Effect.sync(() => {
              received.push(input)
              if (input.sampleID === "record") return { receipt: { PRIVATE_RECORD_KEY: "invalid count" } }
              if (input.sampleID === "codec") return { receipt: "encoded" }
              return { receipt: { marker: 123 }, undeclared: "SECRET" }
            }),
        },
        widgets: { [definition.widget]: view },
        actions: [
          { ...definition, name: "missing_target", target: "local://unknown" },
          { ...definition, name: "missing_type", inputs: { sampleID: { type: "unknown" } } },
          { ...definition, name: "missing_output_type", outputs: { receipt: { type: "unknown" } } },
          { ...definition, name: "dynamic_record", outputs: { receipt: { type: "counts" } } },
          { ...definition, name: "throwing_codec", outputs: { receipt: { type: "failingCodec" } } },
          definition,
        ],
      }),
    ])

    const snapshot = yield* tools.snapshot()
    expect(snapshot.definitions.map((tool) => tool.name)).toContain(definition.name)
    expect(snapshot.definitions.filter((tool) => tool.name.startsWith("missing_"))).toEqual([])
    expect(received).toEqual([])
    const input = { sampleID: "sample-8" }
    const error = yield* execute(snapshot, input).pipe(Effect.flip)
    expect(error.message).toBe('Action "inspect_sample" returned invalid outputs at outputs.receipt.sampleID')
    expect(error.metadata?.actionDiagnostic).toEqual({ stage: "actionSchema", path: "outputs.receipt.sampleID" })
    expect(error.metadata?.actionOutput).toBeUndefined()
    expect(received).toEqual([input])

    const recordError = yield* execute(snapshot, { sampleID: "record" }, "dynamic_record").pipe(Effect.flip)
    expect(recordError.metadata?.actionDiagnostic).toEqual({ stage: "actionSchema", path: "outputs.receipt" })
    expect(recordError.message).not.toContain("PRIVATE_RECORD_KEY")

    const defect = yield* execute(snapshot, { sampleID: "codec" }, "throwing_codec").pipe(Effect.catchDefect(Effect.succeed))
    expect(defect).toMatchObject({ message: 'Action "throwing_codec" returned invalid outputs at outputs' })
  }),
)

it.live("keeps the four named output combinations independent of the renderer and target failures", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const { widget, ...base } = definition
    const named = {
      ...base,
      renderer: "sample/renderer",
      outputs: {
        both: { type: "sampleId", is_displayable: true },
        user: { type: "sampleId", is_displayable: true, filter_from_agent: true },
        model: { type: "sampleId" },
        neither: { type: "sampleId", filter_from_agent: true },
      },
    } satisfies Definition
    const values = { both: "BOTH", user: "USER", model: "MODEL", neither: "NEITHER" }
    const user = { both: values.both, user: values.user }
    const model = { both: values.both, model: values.model }
    const namedView = { ...view, body: { definition: "sample/label", attributes: { text: "{!$attrs.both}" } } }
    const component = { renderer: "text", attributes: { text: { required: true } } } as const
    yield* plugins.activate([
      extension("output-contract", {
        types,
        targets: {
          [named.target]: (input) => {
            if (input.sampleID === "defect") throw new Error(values.model)
            if (input.sampleID === "fail")
              return Effect.fail(new Tool.Error({ message: values.model, metadata: { actionOutput: { outputs: values } } }))
            return Effect.succeed({ ...values, undeclared: "UNDECLARED" })
          },
        },
        widgets: { [widget]: namedView, "sample/invalid": { ...namedView, label: "" } },
        components: { "sample/label": component, "sample/unused": component },
        renderers: {
          [named.renderer]: { type: "sampleId", widget },
          "sample/bad-widget": { type: "sampleId", widget: "sample/absent" },
          "sample/bad-type": { type: "receipt", widget },
          "sample/private-output": { type: "sampleId", widget, output: "model" },
        },
        actions: [
          named,
          { ...named, name: "unknown_renderer", renderer: "sample/absent" },
          { ...named, name: "unknown_widget", renderer: "sample/bad-widget" },
          { ...named, name: "wrong_renderer_type", renderer: "sample/bad-type" },
          { ...named, name: "private_renderer_output", renderer: "sample/private-output" },
          { ...base, name: "invalid_widget", widget: "sample/invalid", outputs: named.outputs },
        ],
      }),
    ])

    const snapshot = yield* tools.snapshot()
    const input = { sampleID: "ok" }
    const result = yield* execute(snapshot, input)
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(model) }])
    expect(result.output).toEqual(model)
    expect(result.metadata?.actionOutput).toEqual({
      outputs: user,
      view: { ...namedView, id: widget, components: { "sample/label": component } },
    })

    for (const [name, stage, path] of [
      ["unknown_renderer", "renderer", "renderers.sample/absent"],
      ["unknown_widget", "widget", "widgets.sample/absent"],
      ["wrong_renderer_type", "renderer", "renderers.sample/bad-type.type"],
      ["private_renderer_output", "renderer", "renderers.sample/private-output.output"],
      ["invalid_widget", "widget", "widgets.sample/invalid.label"],
    ] as const) {
      const fallback = yield* execute(snapshot, input, name)
      expect(fallback.output).toEqual(model)
      expect(fallback.metadata).toMatchObject({ actionOutput: { outputs: user }, actionDiagnostic: { stage, path } })
      expect(fallback.metadata?.actionOutput).not.toHaveProperty("view")
    }

    const failure = yield* execute(snapshot, { sampleID: "fail" }).pipe(Effect.flip)
    expect(failure.message).toBe('Action "inspect_sample" failed at target')
    expect(failure.metadata).toEqual({ actionDiagnostic: { stage: "actionResult", path: "target" } })

    const defect = yield* execute(snapshot, { sampleID: "defect" }).pipe(Effect.catchDefect(Effect.succeed))
    expect(defect).toMatchObject({ message: 'Action "inspect_sample" failed at target' })
  }),
)

it.live("keeps a static registered view when all outputs are model-only", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const tools = yield* Tool.Service
    const confirmation = { label: "Sample confirmed", body: { definition: "tile/text", attributes: { text: "Confirmed" } } }

    yield* plugins.activate([
      extension("static-action", {
        types,
        actions: [{
          ...definition,
          name: "confirm_sample",
          outputs: { note: { type: "sampleId" } },
        }],
        targets: { [definition.target]: () => Effect.succeed({ note: "model only" }) },
        widgets: { [definition.widget]: confirmation },
      }),
    ])

    const result = yield* execute(yield* tools.snapshot(), { sampleID: "sample-9" }, "confirm_sample")
    expect(result.output).toEqual({ note: "model only" })
    expect(result.metadata?.actionOutput).toEqual({ outputs: {}, view: { ...confirmation, id: definition.widget } })
  }),
)
