import type { ActionFormHistory } from "@opencode/schema/action-form-history"
import type { ActionInteraction } from "@opencode/schema/action-interaction"
import { Option, Schema } from "effect"

export type HistoryEntryData = { id: string; info: ActionInteraction.Info; text?: string }

const readLegacyInputs = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

export function latestInput(entries: HistoryEntryData[], card: ActionInteraction.Info["source"], revision: string, fields: readonly string[]) {
  const entry = entries.findLast(({ info, text }) => text !== undefined && info.kind === "submit" &&
    info.revision === revision && info.source.sessionID === card.sessionID &&
    info.source.messageID === card.messageID && info.source.callID === card.callID)

  if (!entry) return
  // Older input cards stored the normalized inputs at the end of the admitted prompt.
  const tail = !entry.info.submitted && entry.text?.match(/\n\nInputs: ([^\n]+)$/)?.[1]
  const values = entry.info.submitted ?? (tail && Option.getOrUndefined(readLegacyInputs(tail)))

  if (values && fields.every((name) => Object.hasOwn(values, name)))
    return { id: entry.id, values: Object.fromEntries(fields.map((name) => [name, values[name]!])) }
}

export type ReplayEditor =
  | { type: "initial" | "closed" }
  | { type: "opening"; controller: AbortController }
  | { type: "editing"; value: ActionFormHistory.Opened }

type Event =
  | { type: "open"; controller: AbortController }
  | { type: "opened"; controller: AbortController; value?: ActionFormHistory.Opened }
  | { type: "close" }

export function transitionReplayEditor(state: ReplayEditor, event: Event): ReplayEditor {
  if (event.type === "open")
    return state.type === "initial" || state.type === "closed"
      ? { type: "opening", controller: event.controller }
      : state
  if (event.type === "close") return { type: "closed" }
  if (state.type !== "opening" || state.controller !== event.controller) return state
  return event.value ? { type: "editing", value: event.value } : { type: "closed" }
}
