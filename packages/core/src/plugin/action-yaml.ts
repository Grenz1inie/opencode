export * as ActionYaml from "./action-yaml.js"

import { McpTarget, type Catalog, type StandardInputType } from "@opencode/plugin/action"
import { Schema } from "effect"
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

export const decode = Schema.decodeUnknownSync(Declaration, { onExcessProperty: "error" })

export function catalog(declarations: readonly (typeof Declaration.Type)[]): Catalog {
  const entries = declarations.map(({ target, inputs, outputs, ...definition }) => ({
    target,
    action: {
      ...definition,
      // Bind adopted copies to this Action's exact target, even if another Action uses the same MCP tool.
      target: JSON.stringify([definition.name, target]),
      inputs: standardFields(inputs),
      outputs: standardFields(outputs),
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
