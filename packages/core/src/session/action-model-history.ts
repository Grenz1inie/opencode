export * as ActionModelHistory from "./action-model-history.js"

import { inArray } from "drizzle-orm"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Effect, Option, Schema } from "effect"
import { DatabaseBatch } from "../database/batch.js"
import type { Database } from "../database/database.js"
import type { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"

const key = (sessionID: string, messageID: string, callID?: string) =>
  "opencode.action-context:" + JSON.stringify([sessionID, messageID, callID ?? null])
const Content = Schema.NonEmptyArray(Tool.Content)
const encode = Schema.encodeSync(Schema.toCodecJson(Content))
const decode = Schema.decodeUnknownSync(Content)
const interaction = Schema.decodeUnknownOption(Schema.Struct({
  kind: ActionInteraction.Info.fields.kind,
  status: ActionInteraction.Info.fields.status,
}))

export function save(storage: KV.Interface, sessionID: string, messageID: string, callID: string | undefined, content: typeof Content.Type) {
  return storage.set(key(sessionID, messageID, callID), encode(content))
}

type Entry = { readonly seq: number; readonly message: SessionMessage.Info }

/** Restore the private projection only on the model-bound history path. */
export const project = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: string, entries: readonly Entry[]) {
  const keys = entries.flatMap(({ message }) => {
    if (message.type === "system" && message.metadata?.actionInteraction) return [key(sessionID, message.id)]
    if (message.type !== "assistant") return []
    return message.content.flatMap((part) => part.type === "tool" && part.state.status === "completed" &&
      part.state.metadata?.actionHistory === true ? [key(sessionID, message.id, part.id)] : [])
  })
  const snapshots = new Map<string, typeof Content.Type>()
  for (const batch of DatabaseBatch.batches(keys, 1)) {
    const rows = yield* db.select().from(KVTable).where(inArray(KVTable.key, batch)).all().pipe(Effect.orDie)
    for (const row of rows) snapshots.set(row.key, decode(row.value))
  }
  return entries.flatMap((entry): Entry[] => {
    const message = entry.message
    if (message.type === "assistant" && snapshots.size) {
      const content = message.content.map((part) => {
        if (part.type !== "tool" || part.state.status !== "completed" || part.state.metadata?.actionHistory !== true) return part
        const content = snapshots.get(key(sessionID, message.id, part.id))
        return content ? { ...part, state: { ...part.state, content } } : part
      })
      return [{ ...entry, message: { ...message, content } }]
    }
    if ((message.type !== "system" && message.type !== "user") || message.text || !message.metadata?.actionInteraction) return [entry]
    const info = Option.getOrUndefined(interaction(message.metadata.actionInteraction))
    if (!info) return [entry]
    if (info.kind === "form") return []
    const content = snapshots.get(key(sessionID, message.id))
    const text = content?.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
    if (info.kind === "result" && info.status === "completed" && !text) return []
    return [{ ...entry, message: {
      type: "system", id: message.id, time: message.time, metadata: { notice: "action-history" },
      text: info.kind === "result" ? `Business operation ${info.status}.${text ? "\n" + text : ""}` : `Recorded user operation: ${info.kind}.`,
    } }]
  })
})
