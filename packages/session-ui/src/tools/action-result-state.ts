import { ActionOutput } from "@opencode/action-ui"
import { CustomerReviews, FlightAction } from "@opencode/flight-action"
import { Option, Schema } from "effect"

import type { ToolProps } from "./tool-renderer"

const readSelection = Schema.decodeUnknownOption(ActionOutput.Selection)

export function actionResultSelection(metadata: ToolProps["metadata"] | undefined) {
  return Option.getOrUndefined(readSelection(metadata?.actionResultSelection))
}

export function isStoredActionResult(metadata: ToolProps["metadata"] | undefined) {
  return !!metadata && Object.hasOwn(metadata, "actionResult") && !ActionOutput.automaticallyDisplayed(metadata)
}

export function isActionResult(tool: string, metadata: ToolProps["metadata"]) {
  return tool === FlightAction.definition.name ||
    tool === CustomerReviews.name ||
    metadata.actionFollowup === true ||
    Object.hasOwn(metadata, "actionResultSelection") ||
    Object.hasOwn(metadata, "actionOutput") ||
    Object.hasOwn(metadata, "actionDiagnostic")
}
