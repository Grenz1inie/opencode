import type { Widget } from "@opencode/flight-action"
import { resolveExternalURL } from "@opencode/util/external-url"
import { Option, Schema } from "effect"

type Actions = { text?: string; url?: string }

type Diagnostic = {
  reason: "invalid" | "unsupported" | "linkBlocked" | "failed"
  action: string
}

export type WidgetActionState =
  | { status: "idle" }
  | { status: "running"; attempt: symbol }
  | { status: "failed"; diagnostic: Diagnostic }

export type WidgetActionEvent =
  | { type: "click"; attempt: symbol; clicks: Widget.Rendered["clicks"] }
  | { type: "succeeded"; attempt: symbol }
  | { type: "failed"; attempt: symbol; action: string }

export const initialWidgetAction: WidgetActionState = { status: "idle" }

const decodeString = Schema.decodeUnknownOption(Schema.NonEmptyString)

type Transition = { state: WidgetActionState; actions?: Actions }

function failed(reason: Diagnostic["reason"], action: string): Transition {
  return { state: { status: "failed", diagnostic: { reason, action } } }
}

export function transitionWidgetAction(state: WidgetActionState, event: WidgetActionEvent): Transition {
  if (event.type !== "click") {
    if (state.status !== "running" || event.attempt !== state.attempt) return { state }

    return event.type === "succeeded" ? { state: initialWidgetAction } : failed("failed", event.action)
  }

  if (state.status === "running" || !event.clicks?.length) return { state }

  let text: string | undefined
  let url: string | undefined

  for (const click of event.clicks) {
    if (click.definition === "action/sendMessage") {
      const content = Option.getOrUndefined(decodeString(click.attributes.content))

      if (text || !content?.trim()) return failed("invalid", click.definition)
      text = content
      continue
    }

    if (click.definition === "action/openLink") {
      if (url) return failed("invalid", click.definition)

      const target = Option.getOrUndefined(decodeString(click.attributes.url))
      url = target && resolveExternalURL(target)

      if (!url) return failed("linkBlocked", click.definition)
      continue
    }

    return failed("unsupported", click.definition)
  }

  return { state: { status: "running", attempt: event.attempt }, actions: { text, url } }
}

export function widgetActionView(state: WidgetActionState) {
  return {
    busy: state.status === "running",
    diagnostic: state.status === "failed" ? state.diagnostic : undefined,
  }
}
