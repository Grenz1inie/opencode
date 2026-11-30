export * as ConfigAgent from "./agent.js"

import { Effect, Schema } from "effect"
import { Permission } from "../permission.js"
import { optional, PositiveInt } from "../schema.js"
import { ConfigModel } from "./model.js"
import { ConfigProvider } from "./provider.js"

export const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u))

export type SubagentMount = typeof SubagentMount.Type
export const SubagentMount = Schema.Union([
  Schema.NonEmptyString,
  Schema.Struct({
    version: Schema.NonEmptyString,
    description: Schema.NonEmptyString.pipe(optional),
    instructions: Schema.NonEmptyString.pipe(optional),
    actions: Schema.Array(Schema.NonEmptyString).pipe(optional),
  }),
]).annotate({ identifier: "Config.Agent.SubagentMount" })

export const SubagentRuleAction = Schema.Struct({
  action: Schema.NonEmptyString,
  inputs: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString).pipe(optional),
})

export const SubagentDelegation = Schema.Struct({
  returns: Schema.Struct({
    action: Schema.NonEmptyString,
    fields: Schema.Record(Schema.NonEmptyString, Schema.Literals(["string", "number", "boolean", "object", "array", "null"])),
  }),
  actions: Schema.Array(Schema.NonEmptyString).pipe(optional),
  then: Schema.Array(Schema.Struct({
    when: Schema.Union([
      Schema.Struct({ field: Schema.NonEmptyString, equals: Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]) }),
      Schema.Struct({ field: Schema.NonEmptyString, gte: Schema.Number }),
    ]),
    run: SubagentRuleAction,
  })).pipe(optional),
})

export interface SubagentRoute extends Schema.Schema.Type<typeof SubagentRoute> {}
export const SubagentRoute = Schema.Struct({
  target: Schema.NonEmptyString,
  when: Schema.Struct({
    field: Schema.NonEmptyString,
    equals: Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
  }),
  bind: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString).pipe(optional),
  run: Schema.Struct({
    ...SubagentRuleAction.fields,
    bind: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString).pipe(optional),
  }).pipe(optional),
  delegate: SubagentDelegation.pipe(optional),
}).annotate({ identifier: "Config.Agent.SubagentRoute" })

export type MainAgent = typeof MainAgent.Type
export const MainAgent = Schema.Struct({
  name: Schema.NonEmptyString,
  system: Schema.String.pipe(optional),
  variables: Schema.JsonObject.pipe(optional),
  subagent_routes: Schema.Array(SubagentRoute).pipe(optional),
}).annotate({ identifier: "Config.Agent.MainAgent" })

export class Info extends Schema.Class<Info>("Config.Agent")({
  model: ConfigModel.Selection.pipe(optional),
  request: ConfigProvider.Request.pipe(optional),
  system: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  main_agent: Schema.Union([Schema.NonEmptyString, Schema.Null]).pipe(optional).annotate({
    description: "Named main Agent from an enabled local plugin, or null to use inline settings",
  }),
  variables: Schema.JsonObject.pipe(optional).annotate({
    description: "Host overrides for the main Agent's default routing variables",
  }),
  subagents: Schema.Record(Schema.NonEmptyString, SubagentMount).pipe(optional).annotate({
    description: "Business subagents pinned by name and version, with optional overrides local to this host",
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
