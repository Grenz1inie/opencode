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

const Paths = Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString)

export const Operation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("edit"), label: Schema.NonEmptyString, field: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("retry"), label: Schema.NonEmptyString }),
  Schema.Struct({
    kind: Schema.Literal("invoke"),
    label: Schema.NonEmptyString,
    action: Schema.NonEmptyString,
    /** With a record, resolve both maps relative to its saved presentation attributes. */
    record: Schema.optionalKey(Schema.Struct({ confirmation: Paths })),
    /** Target input names mapped to dotted paths in saved outputs or record attributes. */
    inputs: Paths,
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
  operations: Schema.Array(Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    recordIDs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  })),
})

export interface Run extends Schema.Schema.Type<typeof Run> {}
export const Run = Schema.Struct({
  card: Card,
  revision: Schema.String,
  operation: Schema.String,
})

export const FunctionCall = Schema.Struct({
  "@call": Schema.Literal("runAction"),
  args: Schema.Struct({ operation: Schema.NonEmptyString }),
})

export interface FunctionRun extends Schema.Schema.Type<typeof FunctionRun> {}
export const FunctionRun = Schema.Struct({
  card: Card,
  revision: Schema.String,
  recordID: Schema.optionalKey(Schema.NonEmptyString),
  version: Schema.Literal("1.0"),
  callAgentFunction: Schema.Struct({
    surfaceId: Schema.NonEmptyString,
    functionCallId: Schema.NonEmptyString,
    callFunction: Schema.Struct({
      "@call": Schema.NonEmptyString,
      args: Schema.optionalKey(Schema.JsonObject),
      catalogId: Schema.optionalKey(Schema.NonEmptyString),
    }),
  }),
})

export interface FunctionResponse extends Schema.Schema.Type<typeof FunctionResponse> {}
export const FunctionResponse = Schema.Struct({
  version: Schema.Literal("1.0"),
  agentFunctionResponse: Schema.Union([
    Schema.Struct({ functionCallId: Schema.String, value: Schema.NullOr(Result) }),
    Schema.Struct({
      functionCallId: Schema.String,
      error: Schema.Struct({ code: Schema.String, message: Schema.String }),
    }),
  ]),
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
    callAgentFunction: {
      input: Schema.toStandardSchemaV1(FunctionRun),
      output: Schema.toStandardSchemaV1(FunctionResponse),
    },
  },
  events: {
    changed: { schema: Schema.toStandardSchemaV1(Changed) },
  },
})
