export * as ConfigAgent from "./agent.js"

import { Effect, Schema } from "effect"
import { Permission } from "../permission.js"
import { optional, PositiveInt } from "../schema.js"
import { ConfigModel } from "./model.js"
import { ConfigProvider } from "./provider.js"

export const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u))

export interface SubagentRoute extends Schema.Schema.Type<typeof SubagentRoute> {}
export const SubagentRoute = Schema.Struct({
  target: Schema.NonEmptyString,
  when: Schema.Struct({
    field: Schema.NonEmptyString,
    equals: Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
  }),
  bind: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString).pipe(optional),
}).annotate({ identifier: "Config.Agent.SubagentRoute" })

export class Info extends Schema.Class<Info>("Config.Agent")({
  model: ConfigModel.Selection.pipe(optional),
  request: ConfigProvider.Request.pipe(optional),
  system: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  subagents: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString).pipe(optional).annotate({
    description: "Business subagent registrations pinned by name and exact version for this host agent",
  }),
  subagent_routes: Schema.Array(SubagentRoute).pipe(optional).annotate({
    description: "Ordered entry rules matching session metadata and binding inputs for mounted business subagents",
  }),
  mode: Schema.Literals(["subagent", "primary", "all"]).pipe(optional),
  hidden: Schema.Boolean.pipe(optional),
  // An unsupported color, such as a V1 theme name, should not drop the whole agent.
  color: Color.pipe(
    Schema.catchDecoding(() => Effect.succeedNone),
    optional,
  ),
  steps: PositiveInt.pipe(optional),
  disabled: Schema.Boolean.pipe(optional),
  permissions: Permission.Ruleset.pipe(optional),
}) {}
