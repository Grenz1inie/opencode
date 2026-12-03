import { InputCard, type ActionHooks, type Definition, type FollowupCondition, type InputField } from "@opencode/plugin/action"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { ConfigAgent } from "@opencode/schema/config/agent"
import { Tool } from "@opencode/schema/tool"
import { Effect, Option, Result, Schema } from "effect"

const Field = { type: Schema.String }
const Declaration = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  target: Schema.String,
  scope: Schema.optionalKey(Schema.Literal("subagent")),
  invocation: Schema.optionalKey(Schema.Literals(["rule", "widget"])),
  widget: Schema.optionalKey(Schema.String),
  renderer: Schema.optionalKey(Schema.String),
  presentations: Schema.optionalKey(Schema.Record(
    Schema.NonEmptyString,
    Schema.Struct({ renderer: Schema.NonEmptyString, description: Schema.NonEmptyString }),
  )),
  defaultPresentations: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  inputCard: Schema.optionalKey(InputCard),
  availableWhen: Schema.optionalKey(ConfigAgent.SubagentRoute.fields.when),
  confirmation: Schema.optionalKey(Schema.Struct({ title: Schema.String, message: Schema.String })),
  followups: Schema.optionalKey(ActionFollowup.Operations),
  inputs: Schema.Record(Schema.String, Schema.Struct({
    ...Field,
    title: Schema.optionalKey(Schema.String),
    is_required: Schema.optionalKey(Schema.Boolean),
    is_user_input: Schema.optionalKey(Schema.Boolean),
  })),
  outputs: Schema.Record(Schema.String, Schema.Struct({
    ...Field,
    is_displayable: Schema.optionalKey(Schema.Boolean),
    filter_from_agent: Schema.optionalKey(Schema.Boolean),
  })),
})

export const ActionCopy = Schema.Struct({
  provider: Schema.NonEmptyString,
  definition: Declaration,
  availability: Schema.Boolean,
  boundInputs: Schema.Array(Schema.String),
  conditionalFollowups: Schema.Array(Schema.String),
})
export type ActionCopy = typeof ActionCopy.Type
const decode = Schema.decodeUnknownOption(ActionCopy)

export interface ActionPublication {
  readonly provider: string
  readonly definitions: ReadonlyMap<string, ActionCopy>
  readonly provides: (target: string) => boolean
  readonly matches: (copy: ActionCopy) => boolean
  readonly restore: (copy: ActionCopy) => Effect.Effect<Tool.Info, Tool.Error>
}

export interface AdoptedAction {
  readonly publication: ActionPublication
  readonly tool: Tool.Info
}

export function captureAction(provider: string, definition: Definition) {
  return Option.getOrUndefined(decode({
    provider,
    definition,
    availability: definition.available !== undefined,
    boundInputs: Object.keys(definition.inputs).filter((key) => definition.inputs[key].bind !== undefined),
    conditionalFollowups: Object.keys(definition.followups ?? {}).filter((key) => definition.followups?.[key].available !== undefined),
  }))
}

export function restoreAction(copy: ActionCopy, live: Definition | undefined, hooks: ActionHooks | undefined) {
  const missing = (field: string) => Result.fail(new Tool.Error({
    message: `Action "${copy.definition.name}" is missing its runtime hook at ${field}`,
  }))
  const available = copy.availability ? live?.available ?? hooks?.available : undefined
  if (copy.availability && typeof available !== "function") return missing("available")

  const inputs: Record<string, InputField> = { ...copy.definition.inputs }
  for (const name of copy.boundInputs) {
    const bind = live?.inputs[name]?.bind ?? hooks?.bind?.[name]
    if (!Object.hasOwn(inputs, name) || typeof bind !== "function") return missing(`inputs.${name}.bind`)
    inputs[name] = { ...inputs[name], bind }
  }

  const followups: Record<string, ActionFollowup.Operation & { available?: FollowupCondition }> = {
    ...copy.definition.followups,
  }
  for (const name of copy.conditionalFollowups) {
    const condition = live?.followups?.[name]?.available ?? hooks?.followups?.[name]
    if (!Object.hasOwn(followups, name) || typeof condition !== "function") return missing(`followups.${name}.available`)
    followups[name] = { ...followups[name], available: condition }
  }

  return Result.succeed({
    ...copy.definition,
    inputs,
    ...(copy.definition.followups !== undefined && { followups }),
    ...(available !== undefined && { available }),
  } satisfies Definition)
}
