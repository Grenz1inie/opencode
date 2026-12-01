export * as ActionFormHistory from "./action-form-history.js"

import { Schema } from "effect"
import { Form } from "./form.js"
import { Rpc } from "./rpc.js"
import { SessionID } from "./session-id.js"

const Source = { sessionID: SessionID, formID: Form.ID }
export const FormSnapshot = Schema.Struct({
  title: Schema.String,
  fields: Form.Fields,
  known: Schema.JsonObject,
})
export type FormSnapshot = typeof FormSnapshot.Type

const Opened = Schema.Struct({ ...Source, form: FormSnapshot })
export type Opened = typeof Opened.Type
const Submission = Schema.Struct({ ...Source, submissionID: Schema.NonEmptyString })
const error = Schema.toStandardSchemaV1(Schema.Null)

export const Definition = Rpc.define({
  id: "opencode.action-form-history",
  methods: {
    open: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...Source, fork: Schema.Boolean })),
      output: Schema.toStandardSchemaV1(Opened),
      errors: { Unavailable: error },
    },
    submit: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...Submission.fields, answer: Form.Answer })),
      output: Schema.toStandardSchemaV1(Submission),
      errors: { Unavailable: error, InvalidAnswer: error, Conflict: error, Rejected: error },
    },
  },
  events: {},
})
