import { ActionInteraction } from "@opencode/schema/action-interaction"
import { Option, Schema } from "effect"

const read = Schema.decodeUnknownOption(ActionInteraction.Info)

/** The visible message is also the text copied or restored to a fork's composer. */
export function submissionText(raw: unknown) {
  if (!raw) return
  const info = Option.getOrUndefined(read(raw))

  if (info?.kind !== "submit" || info.form) return
  return [
    info.label,
    ...Object.values(info.known ?? {}).map((value) => typeof value === "string" ? value : JSON.stringify(value)),
    ...(info.details ?? []),
  ].filter(Boolean).join(" · ") || undefined
}
