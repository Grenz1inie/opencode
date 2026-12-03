export * as ActionInteractionHistory from "./action-interaction.js"

import type { ActionInteraction } from "@opencode/schema/action-interaction"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import type { Bus } from "../bus.js"
import { Form } from "../form.js"
import { ActionConfirmation } from "@opencode/schema/form"
import type { Schema } from "effect"

type Link = Pick<ActionInteraction.Info, "source" | "revision" | "attemptID">
type Dispatch = {
  readonly bound?: Schema.JsonObject | undefined
  readonly confirmation?: readonly string[]
  readonly presentationNames?: readonly string[]
  readonly analyzeResult?: true
  readonly check: Effect.Effect<void, Tool.Error>
}
const links = new WeakMap<Tool.Context, { origin: Link; dispatch: Dispatch }>()
export const link = (context: Tool.Context, origin: Link, dispatch: Dispatch) => links.set(context, { origin, dispatch })
export const original = (context: Tool.Context) => links.get(context)

/** Record a host-owned interaction without admitting a prompt or waking the model. */
export const append = (
  bus: Bus.Interface,
  interaction: ActionInteraction.Info,
  messageID = SessionMessage.ID.create(),
  commit?: () => Effect.Effect<void>,
) => bus.publish(SessionEvent.ActionRecorded, {
  sessionID: SessionID.make(interaction.source.sessionID),
  interaction,
  messageID,
}, { commit }).pipe(Effect.as(messageID))

export const ask = Effect.fnUntraced(function* (
  forms: Form.Interface,
  bus: Bus.Interface,
  origin: Link,
  request: Form.CreateInput,
  known: Schema.JsonObject,
  capture?: (form: Form.Info) => Effect.Effect<void>,
) {
  const form: Form.Info = {
    id: Form.ID.create(), sessionID: request.sessionID, title: request.title, fields: request.fields,
    metadata: { ...request.metadata, known },
  }
  const frozen = { ...origin, form, known, ...(capture && { reusable: true }) }
  yield* append(bus, { ...frozen, kind: "form" }, undefined, capture && (() => capture(form)))
  return yield* forms.ask({
    ...request, ...form,
    onResponse(state) {
      const confirm = request.metadata?.operation === ActionConfirmation.operation
      const kind = state.status === "cancelled" || (confirm && state.answer[ActionConfirmation.field] !== true)
        ? "cancel" : confirm ? "confirm" : "submit"
      return append(bus, { ...frozen, kind, ...(state.status === "answered" && { answer: state.answer }) }).pipe(Effect.asVoid)
    },
  })
})
