import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Flag } from "@opencode/core/flag"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { FlightActionTool } from "@opencode/core/tool/plugin/flight-action"
import { FlightAction } from "@opencode/flight-action"
import { FlightReschedule } from "@opencode/schema/flight-reschedule"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const permission = Layer.mock(Permission.Service, {
  assertNotDenied: ({ action, resources }) => new Permission.BlockedError({ rules: [], permission: action, resources }),
})
const it = testEffect(makePluginTestLayer(permission).pipe(Layer.provide(Layer.succeed(Flag.Overrides, "flight_action"))))

it.live("restores a legacy flight revision with read-only controls after a permission denial", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const bus = yield* Bus.Service
    const host = yield* PluginHost.make(plugins, FlightActionTool.Plugin.id)
    yield* FlightActionTool.Plugin.effect(host)
    const { id: sessionID } = yield* host.session.create()
    const assistantMessageID = SessionMessage.ID.create()
    const callID = "historical-flight"
    const card = { sessionID, messageID: assistantMessageID, callID }
    const input = { originCity: "杭州", destinationCity: "成都", dateOfTravel: "2026-12-05" }
    const first = FlightAction.run(input).tool

    const append = (messageID: SessionMessage.ID) => bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID: messageID,
      agent: Agent.defaultID,
      model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") },
      started: 0,
    })
    yield* append(assistantMessageID)
    yield* bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID,
      assistantMessageID,
      id: callID,
      name: FlightAction.definition.name,
    })
    yield* bus.publish(SessionEvent.Tool.Called, { sessionID, assistantMessageID, id: callID, input, executed: true })
    yield* bus.publish(SessionEvent.Tool.Success, {
      sessionID,
      assistantMessageID,
      id: callID,
      content: [{ type: "text", text: first.content }],
      metadata: { actionOutput: { widget: FlightAction.widget, outputs: first.metadata.actionOutput.outputs } },
      executed: true,
    })

    const revised = FlightAction.run({ ...input, dateOfTravel: "2026-12-06" }).tool
    const previous = { revision: "legacy-revision", outputs: revised.metadata.actionOutput.outputs }
    const codec = Schema.toCodecJson(FlightReschedule.Result)
    expect(Schema.decodeUnknownSync(codec)(previous)).toEqual(previous)
    yield* host.storage.set("flight-date:" + JSON.stringify([sessionID, assistantMessageID, callID]), previous)

    const client = host.rpc(FlightReschedule.Definition)
    expect(yield* client.get(card)).toEqual({ ...previous, available: false })
    expect(yield* client.change({ card, revision: previous.revision, operation: FlightAction.changeDate }).pipe(Effect.flip))
      .toMatchObject({ type: "PermissionDenied" })

    const deliveredLater = SessionMessage.ID.make("msg_000000000000")
    expect(deliveredLater < assistantMessageID).toBe(true)
    yield* append(deliveredLater)
    yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: deliveredLater } })
    expect(yield* client.get(card)).toEqual({ ...previous, available: false })

    yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: assistantMessageID } })
    expect(yield* client.get(card).pipe(Effect.flip)).toMatchObject({ type: "Unavailable" })
  }),
)
