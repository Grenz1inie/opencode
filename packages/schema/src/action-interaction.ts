export * as ActionInteraction from "./action-interaction.js"

import { Schema } from "effect"
import { ActionFollowup } from "./action-followup.js"
import { Form } from "./form.js"
import { optional } from "./schema.js"

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  kind: Schema.Literals(["form", "submit", "select", "confirm", "cancel", "retry", "result"]),
  source: ActionFollowup.Card,
  revision: Schema.String,
  attemptID: Schema.String,
  direct: Schema.Literal(true).pipe(optional),
  card: ActionFollowup.Card.pipe(optional),
  form: Form.Info.pipe(optional),
  known: Schema.JsonObject.pipe(optional),
  knownLabels: Schema.Record(Schema.String, Schema.String).pipe(optional),
  submitted: Schema.JsonObject.pipe(optional),
  answer: Form.Answer.pipe(optional),
  label: Schema.String.pipe(optional),
  details: Schema.Array(Schema.String).pipe(optional),
  reusable: Schema.Boolean.pipe(optional),
  status: Schema.Literals(["completed", "failed", "unconfirmed"]).pipe(optional),
  output: Schema.Json.pipe(optional),
}).annotate({ identifier: "ActionInteraction.Info" })
