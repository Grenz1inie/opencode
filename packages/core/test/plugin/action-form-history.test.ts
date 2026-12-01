import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Form } from "@opencode/core/form"
import { Instructions } from "@opencode/core/instructions/index"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { Tool } from "@opencode/core/tool"
import { ActionFormRuntime } from "@opencode/core/tool/action-form-history"
import { ActionResult } from "@opencode/core/tool/action-result"
import { ActionFormHistory } from "@opencode/schema/action-form-history"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui,action_subagents"))))

it.live("reopens and forks the unanswered query, pins its route, and delivers each submission once", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, ActionFormRuntime.Plugin.id)
    yield* ActionFormRuntime.Plugin.effect(host)
    const selection = yield* PluginHost.make(plugins, ActionResult.Plugin.id)
    yield* ActionResult.Plugin.effect(selection)
    const sessions = yield* Session.Service
    const forms = yield* Form.Service
    const tools = yield* Tool.Service
    const bus = yield* Bus.Service
    const calls: Schema.JsonObject[] = []
    const name = "find_schedule"
    const agent = Agent.defaultID
    const bindings = { network: "regional-rail" }
    const subagent = { name: "schedule.clerk", version: "v1" }
    yield* plugins.activate([{
      id: "public-schedule",
      revision: "1",
      effect: (ctx) => ctx.experimental.action.register({
        actions: [{
          name, scope: "subagent", target: "schedule", description: "Look up the original route.",
          inputs: {
            network: { type: "lightning__textType", is_required: true },
            origin: { type: "lightning__textType", is_required: true, is_user_input: true },
            destination: { type: "lightning__textType", is_required: true, is_user_input: true },
            date: { type: "lightning__dateType", is_required: true, is_user_input: true },
          },
          outputs: { receipt: { type: "text", is_displayable: true } },
          followups: { change: {
            kind: "edit", field: "date", label: "Change date",
            available: (input) => Effect.succeed(input.network === bindings.network),
          } },
        }],
        types: { text: Schema.String },
        targets: { schedule: (input) => Effect.suspend(() => {
          calls.push(input)
          return input.date === "2027-03-15"
            ? Effect.fail(new Tool.Error({ message: "No service on that date" }))
            : Effect.succeed({ receipt: "Recorded " + input.date })
        }) },
      }).pipe(Effect.andThen(ctx.experimental.subagent.register({
        ...subagent, description: "Schedules", instructions: "Find a service.", actions: [name],
      })), Effect.asVoid),
    }])
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(agent, (entry) => { entry.mode = "primary" })
      editor.mountSubagents(agent, { [subagent.name]: subagent.version })
    })
    const parent = yield* host.session.create()
    const sessionID = parent.id
    const prompt = Effect.fnUntraced(function* (text: string) {
      const id = SessionMessage.ID.create()
      yield* sessions.prompt({ sessionID, id, text, resume: false })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: id })
    })
    yield* prompt("查杭州到成都的航班")
    const messageID = SessionMessage.ID.create()
    const callID = "query-schedule"
    const original = { origin: "杭州", destination: "成都" }
    const event = { sessionID, assistantMessageID: messageID }
    yield* bus.publish(SessionEvent.Step.Started, {
      ...event, agent, model: { id: Model.ID.make("test"), providerID: Provider.ID.make("mock") }, started: 0,
    })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id: callID, name })
    yield* bus.publish(SessionEvent.Tool.Called, { ...event, id: callID, input: original, executed: true })
    const pending = yield* Deferred.make<Form.Info>()
    const unlisten = yield* bus.listen((evt) => evt.type === Form.Event.Created.type
      ? Deferred.succeed(pending, Schema.decodeUnknownSync(Form.Event.Created.data)(evt.data).form).pipe(Effect.asVoid)
      : Effect.void)
    const snapshot = yield* tools.snapshot(undefined, {
      actions: new Set([name]), context: { sessionID, agent, subagent: { ...subagent, bindings } },
    })
    const lookup = yield* snapshot.execute({
      sessionID, messageID, agent, call: { type: "tool-call", id: callID, name, input: original },
    }).pipe(Effect.forkChild)
    const source = yield* Effect.raceFirst(Deferred.await(pending), Fiber.join(lookup).pipe(
      Effect.andThen(Effect.die("The schedule Action completed before requesting a date")),
    )).pipe(Effect.ensuring(unlisten))
    yield* forms.reply({ id: source.id, answer: { date: "2027-03-12" } })
    const result = yield* Fiber.join(lookup)
    yield* bus.publish(SessionEvent.Tool.Success, {
      ...event, id: callID, executed: true, content: [{ type: "text", text: "Recorded 2027-03-12" }], metadata: result.metadata,
    })
    yield* prompt("改聊上海到北京")

    const client = host.rpc(ActionFormHistory.Definition)
    const reopened = yield* client.open({ sessionID, formID: source.id, fork: false })
    expect(reopened.form.known).toEqual(original)
    expect(reopened.form.fields.map((field) => field.key)).toEqual(["date"])
    const route = { ...original, ...bindings }
    expect(calls).toEqual([{ ...route, date: "2027-03-12" }])
    const attempt = { sessionID, formID: reopened.formID, submissionID: "second-date", answer: { date: "2027-03-13" } }
    expect(yield* client.submit({ ...attempt, answer: { ...attempt.answer, origin: "辽宁" } }).pipe(Effect.flip))
      .toMatchObject({ type: "InvalidAnswer" })
    yield* Effect.all([client.submit(attempt), client.submit(attempt)], { concurrency: 2 })
    expect(calls).toEqual([{ ...route, date: "2027-03-12" }, { ...route, date: "2027-03-13" }])

    const child = yield* client.open({ sessionID, formID: source.id, fork: true })
    expect(child.sessionID).not.toBe(sessionID)
    expect(child.form.known).toEqual(original)
    expect(calls).toHaveLength(2)
    const before = yield* sessions.messages({ sessionID: child.sessionID })
    expect(JSON.stringify(before)).toContain("查杭州到成都的航班")
    expect(JSON.stringify(before)).not.toContain("改聊上海到北京")
    expect(JSON.stringify(before)).not.toContain("2027-03-12")
    const parentBefore = yield* sessions.messages({ sessionID })
    expect(yield* client.submit({ ...attempt, sessionID: child.sessionID }).pipe(Effect.flip)).toMatchObject({ type: "Unavailable" })
    yield* client.submit({ sessionID: child.sessionID, formID: child.formID, submissionID: "child-date", answer: { date: "2027-03-14" } })
    expect(calls).toEqual(["2027-03-12", "2027-03-13", "2027-03-14"].map((date) => ({ ...route, date })))
    expect(yield* sessions.messages({ sessionID })).toEqual(parentBefore)
    const rows = yield* sessions.messages({ sessionID: child.sessionID, type: "system", order: "asc" })
    const resultRow = rows.findLast((row) => Schema.is(ActionInteraction.Info)(row.metadata?.actionInteraction)
      && row.metadata?.actionInteraction.kind === "result")
    if (!resultRow) return yield* Effect.die("Missing the child's submitted result")
    const info = Schema.decodeUnknownSync(ActionInteraction.Info)(resultRow.metadata?.actionInteraction)
    const resultId = ActionResult.referenceID({ sessionID: child.sessionID, messageID: resultRow.id, id: info.attemptID })
    const database = yield* Database.Service
    const model = { id: Model.ID.make("test"), providerID: Provider.ID.make("mock") }
    yield* bus.publish(SessionEvent.InstructionsUpdated, { sessionID: child.sessionID, delta: {} })
    const history = yield* SessionHistory.entriesForRunner(database.db, child.sessionID, Instructions.empty, model)
    expect(JSON.stringify(toLLMMessages(history.entries.map(({ message }) => message), model))).toContain(resultId)
    const select = Effect.fnUntraced(function* (owner: typeof sessionID) {
      const catalog = yield* tools.snapshot(undefined, { actions: new Set([name]), context: { sessionID: owner, agent, subagent } })
      return yield* catalog.execute({
        sessionID: owner, messageID: SessionMessage.ID.create(), agent,
        call: { type: "tool-call", id: "explicit-selection", name: "show_action_result", input: { resultId } },
      })
    })
    expect((yield* select(child.sessionID)).metadata?.actionResultSelection).toMatchObject({
      id: resultId, result: { outputs: { receipt: "Recorded 2027-03-14" } },
    })
    expect((yield* select(sessionID).pipe(Effect.flip)).message).toContain("unavailable")
    expect(calls).toHaveLength(3)
    const rejected = { ...attempt, submissionID: "rejected-date", answer: { date: "2027-03-15" } }
    const failures = yield* Effect.all([client.submit(rejected).pipe(Effect.flip), client.submit(rejected).pipe(Effect.flip)],
      { concurrency: 2 })
    expect(failures).toMatchObject([{ type: "Rejected" }, { type: "Rejected" }])
    expect(calls.filter((call) => call.date === "2027-03-15")).toHaveLength(1)
  }),
)
