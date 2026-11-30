export * as ActionYaml from "./action-yaml.js"

import { McpTarget, type Catalog, type StandardInputType, type Target } from "@opencode/plugin/action"
import type { createPluginSources } from "@opencode/plugin/source"
import { ConfigAgent } from "@opencode/schema/config/agent"
import { Tool } from "@opencode/schema/tool"
import { FSUtil } from "@opencode/util/fs-util"
import { isRecord } from "@opencode/util/record"
import { Effect, Option, Result, Schema } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ActionInput } from "../tool/action-input.js"

const types = {
  text: "lightning__textType",
  date: "lightning__dateType",
  number: "lightning__numberType",
  integer: "lightning__integerType",
  boolean: "lightning__booleanType",
} satisfies Record<string, StandardInputType>

const Field = { type: Schema.Literals(["text", "date", "number", "integer", "boolean"]) }

const TypeScriptTarget = Schema.Struct({
  kind: Schema.Literal("typescript"),
  file: Schema.NonEmptyString,
  export: Schema.NonEmptyString,
})

const Declaration = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  target: Schema.Union([McpTarget, TypeScriptTarget]),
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

function decode(input: unknown) {
  const declaration = decodeDeclaration(input)
  if (Result.isSuccess(declaration)) return declaration.success
  const name = Option.getOrUndefined(actionName(input))?.name
  throw new Error(name ? `Action "${name}": ${declaration.failure.message}` : declaration.failure.message)
}

type Loaded = {
  readonly declaration: typeof Declaration.Type
  readonly target: typeof McpTarget.Type | Target
  readonly version?: string
}

export async function load(
  input: unknown,
  directory: string,
  read: ReturnType<typeof createPluginSources>["read"],
): Promise<Loaded> {
  const declaration = decode(input)
  const reference = declaration.target
  if (reference.kind === "mcp") return { declaration, target: reference }

  const detail = `Action "${declaration.name}" at target (${reference.file}#${reference.export})`
  try {
    const root = FSUtil.resolve(directory)
    const file = FSUtil.resolve(path.resolve(root, reference.file))
    if (path.win32.parse(reference.file).root || path.extname(file) !== ".ts" || !FSUtil.contains(root, file))
      throw new Error("target.file must reference a .ts file inside the business package")
    const { module, version } = await read(pathToFileURL(file).href)
    const run = isRecord(module) && Object.hasOwn(module, reference.export) ? module[reference.export] : undefined
    if (typeof run !== "function") throw new Error("target.export must name an exported function")
    const target: Target = (input) =>
      Effect.tryPromise({
        try: async () => run(input),
        catch: (error) => new Tool.Error({ message: `${detail} failed`, error }),
      })
    return { declaration, target, version }
  } catch (error) {
    throw new Error(`${detail}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

export function catalog(declarations: readonly Loaded[]): Catalog {
  const entries = declarations.map(
    ({ declaration: { target: reference, inputs, outputs, available, ...definition }, target }) => ({
      target,
      action: {
        ...definition,
        // Bind adopted copies to this exact Action and target reference.
        target: JSON.stringify([definition.name, reference]),
        inputs: standardFields(inputs),
        outputs: standardFields(outputs),
        ...(available && { availableWhen: available }),
      },
    }),
  )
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
