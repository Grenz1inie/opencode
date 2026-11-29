export * as ActionFollowup from "./action-followup.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"

export const Card = Schema.Struct({
  sessionID: Schema.String,
  messageID: Schema.String,
  callID: Schema.String,
})
export type Card = typeof Card.Type

export const Operation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("edit"), label: Schema.NonEmptyString, field: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("retry"), label: Schema.NonEmptyString }),
])
export type Operation = typeof Operation.Type

export const Operations = Schema.Record(Schema.NonEmptyString, Operation)

const Outcome = Schema.Literals(["running", "completed", "failed"])
export const Snapshot = Schema.Struct({
  revision: Schema.String,
  status: Outcome,
  output: Schema.optionalKey(Schema.Json),
  diagnostic: Schema.optionalKey(Schema.JsonObject),
})
export type Snapshot = typeof Snapshot.Type

export const Result = Schema.Struct({
  ...Snapshot.fields,
  operations: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
})
export type Result = typeof Result.Type

export const Run = Schema.Struct({
  card: Card,
  revision: Schema.String,
  operation: Schema.String,
})
export type Run = typeof Run.Type

export const Changed = Schema.Struct({ card: Card, result: Result })
export type Changed = typeof Changed.Type

const error = Schema.toStandardSchemaV1(Schema.Null)

export const Definition = Rpc.define({
  id: "opencode.action-followup",
  methods: {
    get: {
      input: Schema.toStandardSchemaV1(Card),
      output: Schema.toStandardSchemaV1(Result),
      errors: { Unavailable: error },
    },
    run: {
      input: Schema.toStandardSchemaV1(Run),
      output: Schema.toStandardSchemaV1(Schema.NullOr(Result)),
      errors: { Unavailable: error, Conflict: error, InvalidOperation: error, Rejected: error },
    },
  },
  events: {
    changed: { schema: Schema.toStandardSchemaV1(Changed) },
  },
})
