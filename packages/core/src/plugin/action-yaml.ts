export * as ActionYaml from "./action-yaml.js"

import { McpTarget, type ActionContext, type Catalog, type StandardInputType } from "@opencode/plugin/action"
import { ConfigAgent } from "@opencode/schema/config/agent"
import { Effect, Option, Result, Schema } from "effect"
import { ActionInput } from "../tool/action-input.js"

const types = {
  text: "lightning__textType",
  date: "lightning__dateType",
  number: "lightning__numberType",
  integer: "lightning__integerType",
  boolean: "lightning__booleanType",
} satisfies Record<string, StandardInputType>

const Field = { type: Schema.Literals(["text", "date", "number", "integer", "boolean"]) }

const Declaration = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  target: McpTarget,
  scope: Schema.optionalKey(Schema.Literal("subagent")),
  available: Schema.optionalKey(ConfigAgent.SubagentRoute.fields.when),
  confirmation: Schema.optionalKey(Schema.Struct({ title: Schema.NonEmptyString, message: Schema.NonEmptyString })),
  inputs: Schema.Record(
    Schema.NonEmptyString,
    Schema.Struct({
      ...Field,
      title: Schema.optionalKey(Schema.String),
      is_required: Schema.optionalKey(Schema.Boolean),
      is_user_input: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  outputs: Schema.Record(
    Schema.NonEmptyString,
    Schema.Struct({
      ...Field,
      is_displayable: Schema.optionalKey(Schema.Boolean),
      filter_from_agent: Schema.optionalKey(Schema.Boolean),
    }),
  ),
})

const decodeDeclaration = Schema.decodeUnknownResult(Declaration, { onExcessProperty: "error" })
const actionName = Schema.decodeUnknownOption(Schema.Struct({ name: Declaration.fields.name }))

export function decode(input: unknown) {
  const declaration = decodeDeclaration(input)
  if (Result.isSuccess(declaration)) return declaration.success
  const name = Option.getOrUndefined(actionName(input))?.name
  throw new Error(name ? `Action "${name}": ${declaration.failure.message}` : declaration.failure.message)
}

export function catalog(declarations: readonly (typeof Declaration.Type)[]): Catalog {
  const entries = declarations.map(({ target, inputs, outputs, available, ...definition }) => ({
    target,
    action: {
      ...definition,
      // Bind adopted copies to this Action's exact target, even if another Action uses the same MCP tool.
      target: JSON.stringify([definition.name, target]),
      inputs: standardFields(inputs),
      outputs: standardFields(outputs),
      ...(available && {
        available: ({ sessionMetadata }: ActionContext) =>
          Effect.succeed(
            sessionMetadata !== undefined &&
              Object.hasOwn(sessionMetadata, available.field) &&
              sessionMetadata[available.field] === available.equals,
          ),
      }),
    },
  }))
  return {
    actions: entries.map(({ action }) => action),
    targets: Object.fromEntries(entries.map(({ action, target }) => [action.target, target])),
    types: ActionInput.standardTypes,
  }
}

function standardFields<T extends { readonly type: keyof typeof types }>(fields: Readonly<Record<string, T>>) {
  return Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [name, { ...field, type: types[field.type] }]),
  )
}
