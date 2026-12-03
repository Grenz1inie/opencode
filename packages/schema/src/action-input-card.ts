export * as ActionInputCard from "./action-input-card.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

export const SubmitMode = Schema.Literals(["resume_agent", "execute_action"])

const Card = Schema.Struct({
  sessionID: SessionID,
  messageID: SessionMessage.ID,
  callID: Schema.NonEmptyString,
})

export const Action = Schema.Struct({
  name: Schema.NonEmptyString,
  sourceComponentId: Schema.NonEmptyString,
  surfaceId: Schema.NonEmptyString,
  timestamp: Schema.String,
  context: Schema.JsonObject,
})

export const Submit = Schema.Struct({
  card: Card,
  revision: Schema.NonEmptyString,
  submissionID: SessionMessage.ID,
  version: Schema.Literal("1.0"),
  action: Action,
})
export type Submit = typeof Submit.Type

export const Fork = Schema.Struct({ card: Card, revision: Submit.fields.revision })
export type Fork = typeof Fork.Type

const Submitted = Schema.Struct({ messageID: SessionMessage.ID })
const Forked = Schema.Struct({ sessionID: SessionID })
const error = Schema.toStandardSchemaV1(Schema.Null)

export const Definition = Rpc.define({
  id: "opencode.action-input-card",
  methods: {
    submit: {
      input: Schema.toStandardSchemaV1(Submit),
      output: Schema.toStandardSchemaV1(Submitted),
      errors: { Unavailable: error, InvalidAnswer: error, Conflict: error },
    },
    fork: {
      input: Schema.toStandardSchemaV1(Fork),
      output: Schema.toStandardSchemaV1(Forked),
      errors: { Unavailable: error },
    },
  },
  events: {},
})
