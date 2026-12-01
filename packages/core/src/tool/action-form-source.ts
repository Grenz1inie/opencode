export * as ActionFormSource from "./action-form-source.js"

import { ActionFormHistory } from "@opencode/schema/action-form-history"
import { Agent } from "@opencode/schema/agent"
import { Form } from "@opencode/schema/form"
import { Location } from "@opencode/schema/location"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Option, Schema } from "effect"
import type { KV } from "../kv.js"

const Source = Schema.Struct({
  sessionID: SessionID,
  formID: Form.ID,
  messageID: SessionMessage.ID,
  callID: Schema.String,
  location: Location.Ref,
  action: Schema.String,
  agent: Agent.ID,
  subagent: Schema.optionalKey(Agent.BusinessSubagentSelection),
  registration: Schema.String,
  form: ActionFormHistory.FormSnapshot,
  draft: Schema.JsonObject,
  bound: Schema.optionalKey(Schema.JsonObject),
})
export type Source = typeof Source.Type
const encode = Schema.encodeSync(Schema.toCodecJson(Source))
const decode = Schema.decodeUnknownOption(Source)

function key(sessionID: SessionID, formID: Form.ID) {
  return "opencode.action-form:" + JSON.stringify([sessionID, formID])
}

export function capture(storage: KV.Interface, source: Source) {
  return storage.set(key(source.sessionID, source.formID), encode(source))
}

export function read(storage: KV.Interface, sessionID: SessionID, formID: Form.ID) {
  return storage.get(key(sessionID, formID)).pipe(Effect.map((value) => Option.getOrUndefined(decode(value))))
}
