export * as ActionPresentation from "./action-presentation.js"

import { Schema } from "effect"
import { ActionFollowup } from "./action-followup.js"
import { Rpc } from "./rpc.js"

const Input = Schema.Struct({
  card: ActionFollowup.Card,
  resultId: Schema.NonEmptyString,
})
export type Input = typeof Input.Type

const read = {
  input: Schema.toStandardSchemaV1(Input),
  output: Schema.toStandardSchemaV1(Schema.Json),
  errors: { Unavailable: Schema.toStandardSchemaV1(Schema.Null) },
}

export const Definition = Rpc.define({
  id: "opencode.action-presentation",
  methods: { get: read, recover: read },
  events: {},
})
