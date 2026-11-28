import type { Widget } from "@opencode/flight-action"
import { resolveExternalURL } from "@opencode/util/external-url"

type Action =
  | { type: "message"; text: string }
  | { type: "link"; url: string }

type Diagnostic = {
  reason: "invalid" | "unsupported" | "linkBlocked" | "failed"
  action: string
}

export type WidgetActionState =
  | { status: "idle" }
  | { status: "running"; attempt: symbol; action: Action }
  | { status: "failed"; diagnostic: Diagnostic }

export type WidgetActionEvent =
  | { type: "click"; attempt: symbol; clicks: Widget.Rendered["clicks"] }
  | { type: "succeeded" | "failed"; attempt: symbol }
  | { type: "reset" }

export const initialWidgetAction: WidgetActionState = { status: "idle" }

function failed(reason: Diagnostic["reason"], action: string): WidgetActionState {
  return { status: "failed", diagnostic: { reason, action } }
}

export function transitionWidgetAction(state: WidgetActionState, event: WidgetActionEvent): WidgetActionState {
  if (event.type === "reset") return initialWidgetAction
  if (event.type === "click") {
    if (state.status === "running" || !event.clicks?.length) return state
    if (event.clicks.length !== 1) return failed("invalid", "click")

    const click = event.clicks[0]!
    if (click.definition === "action/sendMessage") {
      const text = click.attributes.content
      return typeof text === "string" && text.trim()
        ? { status: "running", attempt: event.attempt, action: { type: "message", text } }
        : failed("invalid", click.definition)
    }
    if (click.definition === "action/openLink") {
      const url = click.attributes.url
      const target = typeof url === "string" ? resolveExternalURL(url) : undefined
      return target
        ? { status: "running", attempt: event.attempt, action: { type: "link", url: target } }
        : failed("linkBlocked", click.definition)
    }
    return failed("unsupported", click.definition)
  }
  if (state.status !== "running" || event.attempt !== state.attempt) return state

  return event.type === "succeeded"
    ? initialWidgetAction
    : failed("failed", state.action.type === "message" ? "action/sendMessage" : "action/openLink")
}

export function widgetActionView(state: WidgetActionState) {
  return {
    busy: state.status === "running",
    diagnostic: state.status === "failed" ? state.diagnostic : undefined,
  }
}
