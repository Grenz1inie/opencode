import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Flag } from "@opencode/core/flag"
import { Form } from "@opencode/core/form"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Layer, Schema, Stream } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "action_ui"))))

it.live("completes the tool with a registered input card instead of opening a form", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, "date-card-fixture")
    const sessions = yield* Session.Service
    const forms = yield* Form.Service
    const tools = yield* Tool.Service
    const bus = yield* Bus.Service
    const targetCalls: unknown[] = []
    const name = "find_schedule"
    const template = {
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      label: "Choose a date",
      body: [
        { id: "root", component: "Column", children: ["reference", "date", "send"] },
        { id: "reference", component: "Text", text: { "@path": "/reference" } },
        {
          id: "date",
          component: "DateTimeInput",
          label: "Departure date",
          value: { "@path": "/date" },
          enableTime: false,
        },
        {
          id: "send",
          component: "Button",
          child: "send-label",
          action: { event: { name: "submit", context: { date: { "@path": "/date" } } } },
        },
        { id: "send-label", component: "Text", text: "Send to model" },
      ],
    } as const
    yield* plugins.activate([
      {
        id: "date-card-fixture",
        revision: "1",
        effect: (context) =>
          context.experimental.action
            .register({
              actions: [
                {
                  name,
                  target: "schedule",
                  description: "Look up the requested schedule.",
                  inputs: {
                    reference: { type: "lightning__textType", is_required: true },
                    date: { type: "lightning__dateType", is_required: true, is_user_input: true },
                  },
                  inputCard: {
                    widget: "date-card",
                    event: "submit",
                    fields: ["date"],
                    bindings: { reference: "reference" },
                  },
                  outputs: { receipt: { type: "text" } },
                },
              ],
              types: { text: Schema.String },
              targets: {
                schedule: (input) =>
                  Effect.sync(() => {
                    targetCalls.push(input)
                    return { receipt: "Queried" }
                  }),
              },
              widgets: { "date-card": template },
            })
            .pipe(Effect.asVoid),
      },
    ])

    const sessionID = (yield* host.session.create()).id
    const promptID = SessionMessage.ID.create()
    yield* sessions.prompt({ sessionID, id: promptID, text: "Show fees for EX-17", resume: false })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: promptID })
    const agent = Agent.defaultID
    const messageID = SessionMessage.ID.create()
    const callID = "schedule-date-card"
    const input = { reference: "EX-17" }
    const event = { sessionID, assistantMessageID: messageID }
    yield* bus.publish(SessionEvent.Step.Started, {
      ...event,
      agent,
      model: { id: Model.ID.make("test"), providerID: Provider.ID.make("mock") },
      started: 0,
    })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id: callID, name })
    yield* bus.publish(SessionEvent.Tool.Called, { ...event, id: callID, input, executed: false })
    const snapshot = yield* tools.snapshot()
    const result = yield* Effect.raceFirst(
      bus.subscribe(Form.Event.Created).pipe(
        Stream.filter((entry) => entry.data.form.sessionID === sessionID),
        Stream.runHead,
        Effect.as({ kind: "blocking-form" as const }),
      ),
      snapshot
        .execute({ sessionID, messageID, agent, call: { type: "tool-call", id: callID, name, input } })
        .pipe(Effect.map((result) => ({ kind: "tool-completed" as const, metadata: result.metadata }))),
    )

    expect(result).toMatchObject({
      kind: "tool-completed",
      metadata: {
        actionInputCard: {
          action: name,
          promptID,
          fields: ["date"],
          event: { name: "submit", component: "send" },
        },
        actionOutput: { view: { ...template, id: "date-card", attributes: { reference: "EX-17" } } },
      },
    })
    expect(yield* forms.list({ sessionID })).toEqual([])
    expect(targetCalls).toEqual([])
    if (result.kind !== "tool-completed") return
    expect(result.metadata?.actionInputCard?.revision).toMatch(/^[0-9a-f]{64}$/)
    yield* bus.publish(SessionEvent.Tool.Success, {
      ...event,
      id: callID,
      executed: false,
      content: [{ type: "text", text: "Input card shown" }],
      metadata: result.metadata,
    })
    expect(yield* sessions.message({ sessionID, messageID })).toMatchObject({
      type: "assistant",
      content: [{ id: callID, state: { status: "completed", metadata: result.metadata } }],
    })
  }),
)
