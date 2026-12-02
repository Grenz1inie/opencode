import type { SessionMessageUser } from "@opencode/client/promise"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { Option, Schema } from "effect"

const read = Schema.decodeUnknownOption(ActionInteraction.Info)

const isText = Schema.is(Schema.String)

/** The visible message is also the text copied or restored to a fork's composer. */
export function submissionText(metadata: SessionMessageUser["metadata"]) {
  if (!metadata?.actionInteraction) return
  const info = Option.getOrUndefined(read(metadata.actionInteraction))

  if (info?.kind !== "submit" || info.form) return

  return [
    info.label,
    ...Object.values(info.known ?? {}).map((value) => isText(value) ? value : JSON.stringify(value)),
    ...(info.details ?? []),
  ].filter(Boolean).join(" · ") || undefined
}
