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

  if (info.knownLabels) {
    const fields = Object.entries(info.knownLabels).flatMap(([key, title]) => {
      const value = info.known?.[key]

      if (value === undefined) return []
      const text = isText(value) ? value : JSON.stringify(value)

      return title ? `${title}: ${text}` : text
    })

    return [...fields, ...(info.details ?? [])].filter(Boolean).join(" · ") || info.label
  }

  return [
    info.label,
    ...Object.values(info.known ?? {}).map((value) => isText(value) ? value : JSON.stringify(value)),
    ...(info.details ?? []),
  ].filter(Boolean).join(" · ") || undefined
}
