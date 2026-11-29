import type { Widget } from "@opencode/action-ui"
import { FlightAction } from "@opencode/flight-action"
import type { FlightReschedule } from "@opencode/schema/flight-reschedule"
import type { FlightRescheduleHost } from "../context"
import { createCardChange } from "./card-change"

export type FlightCard = {
  card: FlightReschedule.Card
  host: FlightRescheduleHost
  view?: FlightAction.View
}

export function createFlightChange(card: () => FlightCard | undefined, unavailable: (cause?: unknown) => string) {
  return createCardChange<FlightReschedule.Result, Widget.Operation, FlightCard>(card, (target, result, operation) => {
    if (result?.available === false) return false

    const view = result ? FlightAction.bind(result.outputs).view : target.view
    const failed = result ? !!result.failure : !target.view

    return view ? !!FlightAction.reschedule(view, operation) : failed && FlightAction.isRetry(operation)
  }, unavailable)
}
