export * as ActionInteractionHistory from "./action-interaction.js"

import type { ActionInteraction } from "@opencode/schema/action-interaction"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import type { Bus } from "../bus.js"

type Link = Pick<ActionInteraction.Info, "source" | "revision" | "attemptID">
const links = new WeakMap<Tool.Context, Link>()
export const link = (context: Tool.Context, original: Link) => links.set(context, original)
export const original = (context: Tool.Context) => links.get(context)

/** Record a host-owned interaction without admitting a prompt or waking the model. */
export const append = (
  bus: Bus.Interface,
  interaction: ActionInteraction.Info,
  messageID = SessionMessage.ID.create(),
) => bus.publish(SessionEvent.ActionRecorded, {
  sessionID: SessionID.make(interaction.source.sessionID),
  interaction,
  messageID,
}).pipe(Effect.as(messageID))
