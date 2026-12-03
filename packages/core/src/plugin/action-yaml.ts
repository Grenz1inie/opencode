export * as ActionYaml from "./action-yaml.js"

import { InputCard, McpTarget, type Catalog, type Renderer, type StandardInputType, type Target } from "@opencode/plugin/action"
import type { createPluginSources } from "@opencode/plugin/source"
import { ConfigAgent } from "@opencode/schema/config/agent"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { Tool } from "@opencode/schema/tool"
import { FSUtil } from "@opencode/util/fs-util"
import { Hash } from "@opencode/util/hash"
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

const ScalarType = Schema.Literals(["text", "date", "number", "integer", "boolean"])
const isScalarType = Schema.is(ScalarType)
type OutputFields = { readonly [name: string]: OutputType }
type OutputList = readonly [OutputType]
type OutputType = typeof ScalarType.Type | OutputFields | OutputList
const OutputFields: Schema.Codec<OutputFields> = Schema.Record(
  Schema.NonEmptyString,
  Schema.suspend(() => OutputType),
)
const OutputList: Schema.Codec<OutputList> = Schema.Tuple([Schema.suspend(() => OutputType)])
const OutputType: Schema.Codec<OutputType> = Schema.Union([ScalarType, OutputList, OutputFields])
const isOutputList = Schema.is(OutputList)
const rendererFields = {
  output: Schema.NonEmptyString,
  widget: Schema.NonEmptyString,
  bindings: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
}
const RendererDeclaration = Schema.Struct({
  ...rendererFields,
  collection: Schema.optionalKey(Schema.Struct({
    path: Schema.NonEmptyString,
    key: Schema.NonEmptyString,
    bindings: Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
  })),
})
const InlineID = Schema.String.check(Schema.isPattern(/^inline:.+:[0-9a-f]{64}$/))
const Origin = Schema.Struct({
  action: Schema.NonEmptyString,
  output: Schema.NonEmptyString,
  typeId: Schema.optionalKey(InlineID),
  rendererId: Schema.optionalKey(InlineID),
}).check(
  Schema.makeFilter((origin) => {
    if (origin.typeId && origin.typeId.slice(0, -64) !== `inline:${origin.action}.${origin.output}:`)
      return "origin.typeId must identify the original Action output"
    if (origin.rendererId && origin.rendererId.slice(0, -64) !== `inline:${origin.action}:`)
      return "origin.rendererId must identify the original Action renderer"
  }),
)
const NamedType = Schema.Struct({
  fields: OutputFields,
  origin: Schema.optionalKey(Origin),
  renderer: Schema.optionalKey(
    Schema.Struct({
      widget: RendererDeclaration.fields.widget,
      bindings: RendererDeclaration.fields.bindings,
    }),
  ),
})
export type NamedType = typeof NamedType.Type
export const decodeNamedType = Schema.decodeUnknownSync(Schema.fromJsonString(NamedType), { onExcessProperty: "error" })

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
  invocation: Schema.optionalKey(Schema.Literal("widget")),
  followups: Schema.optionalKey(ActionFollowup.Operations),
  available: Schema.optionalKey(ConfigAgent.SubagentRoute.fields.when),
  confirmation: Schema.optionalKey(Schema.Struct({ title: Schema.NonEmptyString, message: Schema.NonEmptyString })),
  renderer: Schema.optionalKey(RendererDeclaration),
  presentations: Schema.optionalKey(Schema.Record(
    Schema.NonEmptyString,
    Schema.Struct({ ...rendererFields, description: Schema.NonEmptyString }),
  )),
  defaultPresentations: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  inputCard: Schema.optionalKey(InputCard),
  inputs: Schema.Record(
    Schema.NonEmptyString,
    Schema.Struct({
      type: ScalarType,
      title: Schema.optionalKey(Schema.String),
      is_required: Schema.optionalKey(Schema.Boolean),
      is_user_input: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  outputs: Schema.Record(
    Schema.NonEmptyString,
    Schema.Struct({
      type: Schema.Union([Schema.NonEmptyString, OutputList, OutputFields]),
      is_displayable: Schema.optionalKey(Schema.Boolean),
      filter_from_agent: Schema.optionalKey(Schema.Boolean),
    }),
  ),
}).check(Schema.makeFilter((action) => {
  if (action.renderer && action.presentations) return "Set either renderer or presentations."
}))

const decodeDeclaration = Schema.decodeUnknownResult(Declaration, { onExcessProperty: "error" })
const actionName = Schema.decodeUnknownOption(Schema.Struct({ name: Declaration.fields.name }))

function decode(input: unknown) {
  const declaration = decodeDeclaration(input)
  if (Result.isSuccess(declaration)) return declaration.success
  const name = Option.getOrUndefined(actionName(input))?.name
  throw new Error(name ? `Action "${name}": ${declaration.failure.message}` : declaration.failure.message)
}

type Loaded = ReturnType<typeof resolveOutputs> & {
  readonly target: typeof McpTarget.Type | Target
  readonly version?: string
}

function resolveOutputs(declared: typeof Declaration.Type, namedTypes: ReadonlyMap<string, NamedType>) {
  const outputTypes: Record<string, OutputFields | OutputList> = {}
  const defaults: Array<{ renderer: typeof RendererDeclaration.Type; rendererId?: string }> = []
  const outputs = Object.fromEntries(
    Object.entries(declared.outputs).map(([output, { type, ...field }]) => {
      if (typeof type === "string" && isScalarType(type)) return [output, { ...field, type: types[type] }]

      const named = typeof type === "string" ? namedTypes.get(type) : undefined
      const shape = typeof type === "string" ? named?.fields : type
      if (!shape)
        throw new Error(`Action "${declared.name}" references unknown type "${type}" at outputs.${output}.type`)

      const signature = Hash.sha256(JSON.stringify(shape))
      const origin = named?.origin
      const id =
        origin?.typeId ??
        (typeof type === "string" && !origin
          ? `named:${type}:${signature}`
          : `inline:${origin?.action ?? declared.name}.${origin?.output ?? output}:${signature}`)
      outputTypes[id] = shape

      if (field.is_displayable && named?.renderer) {
        defaults.push({
          renderer: {
            output,
            widget: named.renderer.widget,
            bindings: Object.fromEntries(
              Object.entries(named.renderer.bindings).map(([key, path]) => [key, `${output}.${path}`]),
            ),
          },
          rendererId: origin?.action === declared.name && origin.output === output ? origin.rendererId : undefined,
        })
      }
      return [output, { ...field, type: id }]
    }),
  )
  if (!declared.renderer && !declared.presentations && defaults.length > 1)
    throw new Error(`Action "${declared.name}" has multiple default Widgets at outputs. Set renderer.output.`)
  const fallback = declared.renderer || declared.presentations ? undefined : defaults[0]
  return {
    declaration: { ...declared, outputs, renderer: declared.renderer ?? fallback?.renderer },
    outputTypes,
    originalRendererId: fallback?.rendererId,
  }
}

export async function load(
  input: unknown,
  directory: string,
  read: ReturnType<typeof createPluginSources>["read"],
  namedTypes: ReadonlyMap<string, NamedType>,
): Promise<Loaded> {
  const resolved = resolveOutputs(decode(input), namedTypes)
  const { declaration } = resolved
  const reference = declaration.target
  if (reference.kind === "mcp") return { ...resolved, target: reference }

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
    return { ...resolved, target, version }
  } catch (error) {
    throw new Error(`${detail}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

export function catalog(declarations: readonly Loaded[]): Catalog {
  const resultTypes: Record<string, Schema.Codec<Schema.Json, Schema.Json>> = { ...ActionInput.standardTypes }
  const renderers: Record<string, Renderer> = {}
  const entries = declarations.map(
    ({
      declaration: { target: reference, inputs, outputs, available, renderer, presentations, ...definition },
      outputTypes,
      originalRendererId,
      target,
    }) => {
      for (const [id, shape] of Object.entries(outputTypes)) {
        if (!Object.hasOwn(resultTypes, id)) resultTypes[id] = outputCodec(shape)
      }
      const rendererID =
        originalRendererId ?? (renderer && `inline:${definition.name}:${Hash.sha256(JSON.stringify(renderer))}`)
      if (renderer && rendererID) {
        const type = Object.hasOwn(outputs, renderer.output) ? outputs[renderer.output].type : ""
        renderers[rendererID] = { ...renderer, type }
      }
      const choices = presentations && Object.fromEntries(
        Object.entries(presentations).map(([name, { description, ...choice }]) => {
          const id = `inline:${definition.name}:${Hash.sha256(JSON.stringify([name, choice]))}`
          const type = Object.hasOwn(outputs, choice.output) ? outputs[choice.output].type : ""
          renderers[id] = { ...choice, type }
          return [name, { description, renderer: id }]
        }),
      )
      return {
        target,
        action: {
          ...definition,
          // Bind adopted copies to this exact Action and target reference.
          target: JSON.stringify([definition.name, reference]),
          inputs: standardFields(inputs),
          outputs,
          ...(available && { availableWhen: available }),
          ...(rendererID && { renderer: rendererID }),
          ...(choices && { presentations: choices }),
        },
      }
    },
  )
  return {
    actions: entries.map(({ action }) => action),
    targets: Object.fromEntries(entries.map(({ action, target }) => [action.target, target])),
    types: resultTypes,
    renderers,
  }
}

function outputCodec(type: OutputType): Schema.Codec<Schema.Json, Schema.Json> {
  if (typeof type === "string") return ActionInput.standardTypes[types[type]]
  if (isOutputList(type)) return Schema.Array(outputCodec(type[0]))
  return Schema.Struct(Object.fromEntries(Object.entries(type).map(([name, child]) => [name, outputCodec(child)])))
}

function standardFields<T extends { readonly type: keyof typeof types }>(fields: Readonly<Record<string, T>>) {
  return Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [name, { ...field, type: types[field.type] }]),
  )
}
