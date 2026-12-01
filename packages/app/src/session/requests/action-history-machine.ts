import type { ActionFormHistory } from "@opencode/schema/action-form-history"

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
