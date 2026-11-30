export * as ActionFollowup from "./action-followup.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

export interface Card extends Schema.Schema.Type<typeof Card> {}
export const Card = Schema.Struct({
  sessionID: Schema.String,
  messageID: Schema.String,
  callID: Schema.String,
})

export const Operation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("edit"), label: Schema.NonEmptyString, field: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("retry"), label: Schema.NonEmptyString }),
  Schema.Struct({
    kind: Schema.Literal("invoke"),
    label: Schema.NonEmptyString,
    action: Schema.NonEmptyString,
    /** Target input names mapped to dotted paths (including array indices) in the saved user outputs. */
    inputs: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
  }),
])
export type Operation = typeof Operation.Type

export const Operations = Schema.Record(Schema.NonEmptyString, Operation)

const Outcome = Schema.Literals(["running", "completed", "failed", "unconfirmed"])
export const Snapshot = Schema.Struct({
  revision: Schema.String,
  status: Outcome,
  output: optional(Schema.Json),
  diagnostic: optional(Schema.JsonObject),
})

export interface Result extends Schema.Schema.Type<typeof Result> {}
export const Result = Schema.Struct({
  ...Snapshot.fields,
  operations: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
})

export interface Run extends Schema.Schema.Type<typeof Run> {}
export const Run = Schema.Struct({
  card: Card,
  revision: Schema.String,
  operation: Schema.String,
})
export const Changed = Schema.Struct({ card: Card, result: Result })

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
      errors: {
        Unavailable: error, Conflict: error, InvalidOperation: error, Rejected: error,
        ConditionFailed: error, PermissionDenied: error,
      },
    },
  },
  events: {
    changed: { schema: Schema.toStandardSchemaV1(Changed) },
  },
})
